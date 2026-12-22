import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { issueInvite } from '../src/auth/invites';
import { EmailSendError } from '../src/email/transport';
import {
  call,
  confirmationPathOf,
  createAuthApp,
  migrateTestDatabase,
  sessionCookie,
  testSettings,
  trustedOrigin,
  untrustedOrigin,
  uniqueClientIp,
} from './helpers/auth-harness';
import { captureLogs } from './helpers/log-capture';
import { createTestDatabase, runDatabaseTests, type TestDatabase } from './helpers/test-database';

// Email verification of a password sign-up (docs/auth-contract.md, "Email verification", LAB-74)
// on a disposable PostgreSQL 18 database, with the memory transport. Runs when
// CERTLAB_TEST_DATABASE_URL is set, and always in CI. Every value is a test value.

const password = 'sentinel-password-7a2c4e';
const signInPage = `${trustedOrigin}/sign-in`;

let database: TestDatabase;

describe.skipIf(!runDatabaseTests)('email verification of a password sign-up', () => {
  let harness: ReturnType<typeof createAuthApp>;

  beforeAll(async () => {
    database = await createTestDatabase();
    await migrateTestDatabase(database);
  });

  afterAll(async () => {
    await database.drop();
  });

  beforeEach(() => {
    harness = createAuthApp(database, { logger: captureLogs().logger });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function verified(email: string) {
    const { rows } = await database.pool.query<{ email_verified: boolean }>(
      'SELECT email_verified FROM "user" WHERE email = $1',
      [email],
    );
    return rows.map((row) => row.email_verified);
  }

  const emailsTo = (email: string) => harness.email.sent.filter((m) => m.to === email);

  async function signUp(email: string, extra: Record<string, unknown> = {}) {
    // The invite admission of stage still runs (LAB-64 decides whether stage keeps it).
    const { token } = await issueInvite(database.pool, email);
    return await call(harness.app, 'POST', '/auth/sign-up/email', {
      body: { name: 'Tester', email, password, ...extra },
      invite: token,
    });
  }

  const signIn = (email: string) =>
    call(harness.app, 'POST', '/auth/sign-in/email', { body: { email, password } });

  /** Where a redirect points, with its `error` code. */
  function redirectOf(response: Response) {
    const url = new URL(response.headers.get('Location') ?? '', trustedOrigin);
    return { target: `${url.origin}${url.pathname}`, error: url.searchParams.get('error') };
  }

  it('sends the link on sign-up and opens no session until the email is confirmed', async () => {
    const email = 'pending@example.test';

    const response = await signUp(email);

    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await verified(email)).toEqual([false]);
    expect(emailsTo(email)).toHaveLength(1);
    const link = new URL(confirmationPathOf(harness.email.sent, email), testSettings.baseURL);
    expect(link.pathname).toBe('/auth/verify-email');
    expect(link.searchParams.get('callbackURL')).toBe(signInPage);

    const refused = await signIn(email);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { code: string }).code).toBe('EMAIL_NOT_VERIFIED');
    expect(refused.headers.getSetCookie()).toEqual([]);
    // Sign-in never sends the link again: only the resend does.
    expect(emailsTo(email)).toHaveLength(1);
  });

  it('confirms the email without a session, then the normal sign-in reaches a protected route', async () => {
    const email = 'confirm@example.test';
    await signUp(email);

    const confirmed = await call(harness.app, 'GET', confirmationPathOf(harness.email.sent, email));

    expect(confirmed.status).toBe(302);
    expect(redirectOf(confirmed)).toEqual({ target: signInPage, error: null });
    expect(sessionCookie(confirmed)).toBeUndefined();
    expect(await verified(email)).toEqual([true]);

    const signedIn = await signIn(email);
    expect(signedIn.status).toBe(200);
    const cookie = sessionCookie(signedIn);
    expect(cookie).toBeDefined();
    const me = await call(harness.app, 'GET', '/v1/me', { cookie: cookie ?? '', origin: '' });
    expect(me.status).toBe(200);
  });

  it('refuses a link that was already used, without a session', async () => {
    const email = 'reused@example.test';
    await signUp(email);
    const path = confirmationPathOf(harness.email.sent, email);
    expect((await call(harness.app, 'GET', path)).status).toBe(302);

    const again = await call(harness.app, 'GET', path);

    expect(again.status).toBe(302);
    expect(redirectOf(again)).toEqual({ target: signInPage, error: 'INVALID_TOKEN' });
    expect(sessionCookie(again)).toBeUndefined();
  });

  it('refuses an invalid link and an expired one, and the email stays unconfirmed', async () => {
    const email = 'expired@example.test';
    await signUp(email);
    const path = confirmationPathOf(harness.email.sent, email);
    const forged = path.replace(/token=[^&]+/, 'token=sentinel.invalid.token');

    const invalid = await call(harness.app, 'GET', forged);
    expect(redirectOf(invalid)).toEqual({ target: signInPage, error: 'INVALID_TOKEN' });

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 61 * 60 * 1000);
    const expired = await call(harness.app, 'GET', path);
    vi.useRealTimers();

    expect(redirectOf(expired)).toEqual({ target: signInPage, error: 'TOKEN_EXPIRED' });
    expect(sessionCookie(expired)).toBeUndefined();
    expect(await verified(email)).toEqual([false]);
    expect((await signIn(email)).status).toBe(403);
  });

  it('confirms only the account of the link', async () => {
    await signUp('first@example.test');
    await signUp('second@example.test');

    await call(harness.app, 'GET', confirmationPathOf(harness.email.sent, 'first@example.test'));

    expect(await verified('first@example.test')).toEqual([true]);
    expect(await verified('second@example.test')).toEqual([false]);
  });

  it('refuses a link whose destination is outside the trusted origins', async () => {
    const email = 'untrusted-link@example.test';
    await signUp(email);
    const path = confirmationPathOf(harness.email.sent, email).replace(
      /callbackURL=[^&]+/,
      `callbackURL=${encodeURIComponent(`${untrustedOrigin}/sign-in`)}`,
    );

    const response = await call(harness.app, 'GET', path);

    expect(response.status).toBe(403);
    expect(((await response.json()) as { code: string }).code).toBe('INVALID_CALLBACK_URL');
    expect(await verified(email)).toEqual([false]);
  });

  it('refuses a sign-up whose destination is outside the trusted origins', async () => {
    const email = 'untrusted-sign-up@example.test';

    const response = await signUp(email, { callbackURL: `${untrustedOrigin}/sign-in` });

    expect(response.status).toBe(403);
    expect(emailsTo(email)).toEqual([]);
  });

  it('writes the email in the language of the request', async () => {
    const email = 'language@example.test';
    const { token } = await issueInvite(database.pool, email);

    await call(harness.app, 'POST', '/auth/sign-up/email', {
      body: { name: 'Tester', email, password },
      invite: token,
      headers: { 'Accept-Language': 'pt-BR,pt;q=0.9' },
    });

    expect(emailsTo(email).map((m) => m.subject)).toEqual(['Confirme seu e-mail na CertLab']);
  });

  it('keeps the account pending when the email cannot be sent, so a resend recovers it', async () => {
    const email = 'send-failure@example.test';
    const send = vi
      .spyOn(harness.email, 'send')
      .mockRejectedValueOnce(new EmailSendError('MessageRejected'));

    const response = await signUp(email);

    // The account exists and the answer is the usual one; the resend sends a working link.
    expect(send).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await verified(email)).toEqual([false]);
    const resent = await call(harness.app, 'POST', '/auth/send-verification-email', {
      body: { email },
    });
    expect(resent.status).toBe(200);
    await call(harness.app, 'GET', confirmationPathOf(harness.email.sent, email));
    expect(await verified(email)).toEqual([true]);
  });

  describe('the resend', () => {
    const resend = (email: string, ip = uniqueClientIp()) =>
      call(harness.app, 'POST', '/auth/send-verification-email', { body: { email }, ip });

    it('sends a new link that confirms the pending email', async () => {
      const email = 'resend@example.test';
      await signUp(email);

      const response = await resend(email);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: true });
      expect(emailsTo(email)).toHaveLength(2);
      const confirmed = await call(
        harness.app,
        'GET',
        confirmationPathOf(harness.email.sent, email),
      );
      expect(redirectOf(confirmed)).toEqual({ target: signInPage, error: null });
      expect(await verified(email)).toEqual([true]);
    });

    it('answers an unknown and a confirmed email as a pending one, and sends nothing', async () => {
      const email = 'resend-confirmed@example.test';
      await signUp(email);
      await call(harness.app, 'GET', confirmationPathOf(harness.email.sent, email));

      const unknown = await resend('resend-unknown@example.test');
      const confirmed = await resend(email);

      for (const response of [unknown, confirmed]) {
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ status: true });
      }
      expect(emailsTo('resend-unknown@example.test')).toEqual([]);
      expect(emailsTo(email)).toHaveLength(1);
    });

    it('stops at the limit of 3 per IP in 15 minutes', async () => {
      const email = 'resend-limit@example.test';
      await signUp(email);
      const ip = uniqueClientIp();

      const statuses = [];
      for (let attempt = 0; attempt < 4; attempt += 1) {
        statuses.push((await resend(email, ip)).status);
      }
      const refused = await resend(email, ip);

      expect(statuses).toEqual([200, 200, 200, 429]);
      expect(refused.status).toBe(429);
      expect(refused.headers.get('Retry-After')).not.toBeNull();
      // The sign-up email and three resends; nothing after the limit.
      expect(emailsTo(email)).toHaveLength(4);
    });
  });
});
