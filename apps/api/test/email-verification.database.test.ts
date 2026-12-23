import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { issueInvite } from '../src/modules/auth/services/invites';
import { EmailSendError } from '../src/infrastructure/email/transport';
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
import { redirectOf } from './helpers/oauth-provider';
import { createTestDatabase, runDatabaseTests, type TestDatabase } from './helpers/test-database';

// Email verification of a password sign-up (docs/auth-contract.md, "Email verification", LAB-74)
// on a disposable PostgreSQL 18 database per admission mode, with the memory transport: with an
// invite, and with the open sign-up of stage (AUTH_REQUIRE_INVITE=false, LAB-64). Runs when
// CERTLAB_TEST_DATABASE_URL is set, and always in CI. Every value is a test value.

const password = 'sentinel-password-7a2c4e';
const signInPage = `${trustedOrigin}/sign-in`;

const admissionModes = [
  { admission: 'with an invite', requireInvite: true },
  { admission: 'with open sign-up', requireInvite: false },
];

describe.skipIf(!runDatabaseTests).each(admissionModes)(
  'email verification of a password sign-up, $admission',
  ({ requireInvite }) => {
    let database: TestDatabase;
    let harness: ReturnType<typeof createAuthApp>;
    let logs: ReturnType<typeof captureLogs>;

    beforeAll(async () => {
      database = await createTestDatabase();
      await migrateTestDatabase(database);
    });

    afterAll(async () => {
      await database.drop();
    });

    beforeEach(() => {
      logs = captureLogs();
      harness = createAuthApp(database, { logger: logs.logger, requireInvite });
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

    async function signUp(
      email: string,
      extra: Record<string, unknown> = {},
      headers: Record<string, string> = {},
    ) {
      const invite = requireInvite ? (await issueInvite(database.pool, email)).token : undefined;
      return await call(harness.app, 'POST', '/auth/sign-up/email', {
        body: { name: 'Tester', email, password, ...extra },
        ...(invite === undefined ? {} : { invite }),
        headers,
      });
    }

    const signIn = (email: string) =>
      call(harness.app, 'POST', '/auth/sign-in/email', { body: { email, password } });

    /** Opens the last confirmation link sent to the address. */
    const confirm = (email: string) =>
      call(harness.app, 'GET', confirmationPathOf(harness.email.sent, email));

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

      const confirmed = await confirm(email);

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

    it('confirms once when the same link is opened twice at the same time, without a session', async () => {
      // Eight pairs: the first opens of a fresh app can run one after the other, the later ones race.
      for (const pair of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']) {
        const email = `parallel-${pair}@example.test`;
        await signUp(email);
        const path = confirmationPathOf(harness.email.sent, email);

        const opens = await Promise.all([
          call(harness.app, 'GET', path),
          call(harness.app, 'GET', path),
        ]);

        expect(opens.map((open) => redirectOf(open).error).sort()).toEqual(['INVALID_TOKEN', null]);
        expect(opens.map(sessionCookie)).toEqual([undefined, undefined]);
        expect(await verified(email)).toEqual([true]);
      }
    });

    it('refuses an invalid link and an expired one, and the email stays unconfirmed', async () => {
      const email = 'expired@example.test';
      await signUp(email);
      const path = confirmationPathOf(harness.email.sent, email);
      const forged = path.replace(/token=[^&]+/, 'token=sentinel.invalid.token');

      const invalid = await call(harness.app, 'GET', forged);
      expect(redirectOf(invalid)).toEqual({ target: signInPage, error: 'INVALID_TOKEN' });
      // The real payload under a wrong signature confirms nothing either.
      const resigned = path.replace(/(token=[^.&]+\.[^.&]+\.)[^&]+/, '$1sentinel-signature');
      const unsigned = await call(harness.app, 'GET', resigned);
      expect(redirectOf(unsigned)).toEqual({ target: signInPage, error: 'INVALID_TOKEN' });
      expect(await verified(email)).toEqual([false]);

      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 61 * 60 * 1000);
      const expired = await call(harness.app, 'GET', path);
      vi.useRealTimers();

      expect(redirectOf(expired)).toEqual({ target: signInPage, error: 'TOKEN_EXPIRED' });
      expect(sessionCookie(expired)).toBeUndefined();
      expect(await verified(email)).toEqual([false]);
      expect((await signIn(email)).status).toBe(403);
    });

    it('keeps a confirmation when the token expires between the check and the endpoint', async () => {
      const email = 'expires-in-between@example.test';
      await signUp(email);
      const path = confirmationPathOf(harness.email.sent, email);
      // The clock passes the 1-hour validity right after the confirmation is written.
      vi.useFakeTimers({ toFake: ['Date'] });
      const query = database.pool.query.bind(database.pool) as (
        ...values: unknown[]
      ) => Promise<unknown>;
      const passTheValidity = async (...args: unknown[]) => {
        const result = await query(...args);
        const [config] = args;
        const text = typeof config === 'string' ? config : (config as { text?: string }).text;
        if (text?.startsWith('update "user"') === true)
          vi.setSystemTime(Date.now() + 61 * 60 * 1000);
        return result;
      };
      // An own `query` over the one of the pool prototype, deleted after the request.
      Object.assign(database.pool, { query: passTheValidity });

      const response = await call(harness.app, 'GET', path);
      Reflect.deleteProperty(database.pool, 'query');
      vi.useRealTimers();

      expect(redirectOf(response)).toEqual({ target: signInPage, error: null });
      expect(sessionCookie(response)).toBeUndefined();
      expect(await verified(email)).toEqual([true]);
    });

    it('confirms on a destination with Unicode, redirecting to its encoded form', async () => {
      const email = 'unicode-destination@example.test';
      await signUp(email);
      const path = confirmationPathOf(harness.email.sent, email).replace(
        /callbackURL=[^&]+/,
        `callbackURL=${encodeURIComponent(`${trustedOrigin}/entrar-ção`)}`,
      );

      const response = await call(harness.app, 'GET', path);

      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe(`${trustedOrigin}/entrar-%C3%A7%C3%A3o`);
      expect(await verified(email)).toEqual([true]);
    });

    it('confirms only the account of the link', async () => {
      await signUp('first@example.test');
      await signUp('second@example.test');

      await confirm('first@example.test');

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

    it('refuses a relative destination to another host before confirming, and keeps a safe path', async () => {
      const email = 'relative-destination@example.test';
      await signUp(email);
      const link = confirmationPathOf(harness.email.sent, email);
      const withDestination = (destination: string) =>
        link.replace(/callbackURL=[^&]+/, `callbackURL=${encodeURIComponent(destination)}`);

      for (const destination of ['//untrusted.example', '//untrusted.example/entrar-ção']) {
        const refused = await call(harness.app, 'GET', withDestination(destination));

        expect(refused.status).toBe(403);
        expect(((await refused.json()) as { code: string }).code).toBe('INVALID_CALLBACK_URL');
        expect(sessionCookie(refused)).toBeUndefined();
        expect(await verified(email)).toEqual([false]);
      }

      const accepted = await call(harness.app, 'GET', withDestination('/sign-in'));

      expect(accepted.status).toBe(302);
      expect(accepted.headers.get('Location')).toBe('/sign-in');
      expect(await verified(email)).toEqual([true]);
    });

    it('confirms on a relative destination with Unicode, redirecting to its encoded form', async () => {
      const email = 'relative-unicode@example.test';
      await signUp(email);
      const path = confirmationPathOf(harness.email.sent, email).replace(
        /callbackURL=[^&]+/,
        `callbackURL=${encodeURIComponent('/entrar-ção')}`,
      );

      const response = await call(harness.app, 'GET', path);

      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe('/entrar-%C3%A7%C3%A3o');
      expect(sessionCookie(response)).toBeUndefined();
      expect(await verified(email)).toEqual([true]);
    });

    it('refuses a sign-up whose destination is outside the trusted origins', async () => {
      const email = 'untrusted-sign-up@example.test';

      const response = await signUp(email, { callbackURL: `${untrustedOrigin}/sign-in` });

      expect(response.status).toBe(403);
      expect(emailsTo(email)).toEqual([]);
    });

    it('writes the email in the language of the request', async () => {
      const email = 'language@example.test';

      await signUp(email, {}, { 'Accept-Language': 'pt-BR,pt;q=0.9' });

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
      await confirm(email);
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
        const confirmed = await confirm(email);
        expect(redirectOf(confirmed)).toEqual({ target: signInPage, error: null });
        expect(await verified(email)).toEqual([true]);
      });

      it('answers an unknown and a confirmed email as a pending one, and sends nothing', async () => {
        const email = 'resend-confirmed@example.test';
        await signUp(email);
        await confirm(email);

        const [unknown, confirmed] = await Promise.all([
          resend('resend-unknown@example.test'),
          resend(email),
        ]);

        expect([unknown.status, confirmed.status]).toEqual([200, 200]);
        expect([await unknown.json(), await confirmed.json()]).toEqual([
          { status: true },
          { status: true },
        ]);
        expect(emailsTo('resend-unknown@example.test')).toEqual([]);
        expect(emailsTo(email)).toHaveLength(1);
      });

      it('answers a failed send as a sent one, and a later resend recovers the email', async () => {
        const email = 'resend-failure@example.test';
        await signUp(email);
        const ip = uniqueClientIp();
        const send = vi
          .spyOn(harness.email, 'send')
          .mockRejectedValueOnce(new EmailSendError('MessageRejected'));

        const failed = await resend(email, ip);

        expect(send).toHaveBeenCalledTimes(1);
        expect(failed.status).toBe(200);
        expect(await failed.json()).toEqual({ status: true });
        expect(sessionCookie(failed)).toBeUndefined();
        expect(await verified(email)).toEqual([false]);
        expect(logs.lines()).toContainEqual(
          expect.objectContaining({
            source: 'better-auth',
            errorType: 'EmailSendError',
            causeType: 'MessageRejected',
          }),
        );
        expect(logs.raw()).not.toContain(email);

        expect((await resend(email, ip)).status).toBe(200);
        await confirm(email);
        expect(await verified(email)).toEqual([true]);
        // The failed send counts in the limit: the third resend is the last one of the window.
        expect((await resend(email, ip)).status).toBe(200);
        expect((await resend(email, ip)).status).toBe(429);
      });

      it('answers the same with and without a session, and still sends to a pending email', async () => {
        const confirmedEmail = 'resend-with-session@example.test';
        const pendingEmail = 'resend-other-pending@example.test';
        await signUp(confirmedEmail);
        await confirm(confirmedEmail);
        await signUp(pendingEmail);
        const cookie = sessionCookie(await signIn(confirmedEmail)) ?? '';
        expect(cookie).not.toBe('');
        const resendWith = (email: string, withCookie: boolean) =>
          call(harness.app, 'POST', '/auth/send-verification-email', {
            body: { email },
            ...(withCookie ? { cookie } : {}),
          });

        const answers = [];
        for (const withCookie of [false, true]) {
          for (const email of [confirmedEmail, pendingEmail]) {
            const response = await resendWith(email, withCookie);
            answers.push([response.status, await response.json()]);
          }
        }

        expect(answers).toEqual(Array(4).fill([200, { status: true }]));
        expect(emailsTo(confirmedEmail)).toHaveLength(1);
        // The sign-up email and one resend for each request, with and without the session.
        expect(emailsTo(pendingEmail)).toHaveLength(3);
      });

      it('stops at the limit of 3 per IP in 15 minutes', async () => {
        const email = 'resend-limit@example.test';
        await signUp(email);
        const ip = uniqueClientIp();

        const accepted = [];
        for (let attempt = 0; attempt < 3; attempt += 1) {
          accepted.push((await resend(email, ip)).status);
        }
        const refused = await resend(email, ip);

        expect(accepted).toEqual([200, 200, 200]);
        expect(refused.status).toBe(429);
        expect(refused.headers.get('Retry-After')).not.toBeNull();
        // The sign-up email and three resends; nothing after the limit.
        expect(emailsTo(email)).toHaveLength(4);
      });
    });
  },
);
