import { errorEnvelopeSchema } from '@certlab/contracts/errors';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { issueInvite } from '../src/modules/auth/services/invites';
import { escapeHtml } from '../src/infrastructure/email/layout';
import { EmailSendError } from '../src/infrastructure/email/transport';
import {
  call,
  createAuthApp,
  defined,
  migrateTestDatabase,
  sessionCookie,
  testSettings,
  trustedOrigin,
  untrustedOrigin,
  signUpConfirmed,
} from './helpers/auth-harness';
import { captureLogs } from './helpers/log-capture';
import {
  createTestDatabase,
  parseTestDatabaseUrl,
  runDatabaseTests,
  type TestDatabase,
} from './helpers/test-database';

// Password reset (docs/auth-contract.md, "Password reset", decision D5) on fictitious accounts in a
// disposable PostgreSQL 18, with the memory transport: no email leaves. Runs when
// CERTLAB_TEST_DATABASE_URL is set, and always in CI.

const password = 'sentinel-password-58a7c1';
const newPassword = 'sentinel-new-password-58b2d3';
const redirectTo = `${trustedOrigin}/reset-password`;
const genericBody = {
  status: true,
  message: 'If this email exists in our system, check your email for the reset link',
};

let database: TestDatabase;

/** The server of CERTLAB_TEST_DATABASE_URL, for a connection outside the pool of the app. */
function testServer() {
  return parseTestDatabaseUrl(defined(process.env.CERTLAB_TEST_DATABASE_URL, 'the test server'));
}

describe.skipIf(!runDatabaseTests)('password reset', () => {
  let logs: ReturnType<typeof captureLogs>;
  let harness: ReturnType<typeof createAuthApp>;

  beforeAll(async () => {
    database = await createTestDatabase();
    await migrateTestDatabase(database);
  });

  afterAll(async () => {
    await database.drop();
  });

  beforeEach(() => {
    logs = captureLogs();
    harness = createAuthApp(database, { logger: logs.logger });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Signs up an invited user with a password; returns its session cookie and id. */
  async function signUp(email: string, subject: Pick<typeof harness, 'app' | 'email'> = harness) {
    const { token } = await issueInvite(database.pool, email);
    const cookie = await signUpConfirmed(
      subject,
      { name: 'Tester', email, password },
      { invite: token },
    );
    return { cookie, userId: await userIdOf(email) };
  }

  async function userIdOf(email: string) {
    const { rows } = await database.pool.query<{ id: string }>(
      'SELECT id FROM "user" WHERE email = $1',
      [email],
    );
    return defined(rows[0]?.id, 'the user id');
  }

  /** A user with only a Google account, as an OAuth sign-up leaves it. */
  async function oauthOnlyUser(email: string) {
    const userId = `oauth-only-${email}`;
    await database.pool.query(
      `INSERT INTO "user" (id, name, email, email_verified, updated_at)
       VALUES ($1, 'Tester', $2, true, now())`,
      [userId, email],
    );
    await database.pool.query(
      `INSERT INTO account (id, account_id, provider_id, user_id, updated_at)
       VALUES ($1, $2, 'google', $3, now())`,
      [`account-${userId}`, `google-${userId}`, userId],
    );
    return userId;
  }

  function requestReset(
    email: string,
    options: { app?: typeof harness.app; language?: string } = {},
  ) {
    return call(options.app ?? harness.app, 'POST', '/auth/request-password-reset', {
      body: { email, redirectTo },
      headers: options.language === undefined ? {} : { 'Accept-Language': options.language },
    });
  }

  /** The token of a reset link. */
  function tokenOf(link: string) {
    return defined(/\/reset-password\/([^?]+)\?/.exec(link)?.[1], 'the token of the link');
  }

  /** The reset emails sent so far, without the confirmation emails of the sign-ups (LAB-74). */
  function resetEmails(sent = harness.email.sent) {
    return sent.filter((message) => message.text.includes('/reset-password/'));
  }

  /** The link and the token of the only reset email sent to the address. */
  function emailedLink(email: string, sent = harness.email.sent) {
    // The confirmation email of the sign-up goes to the same address first (LAB-74).
    const messages = resetEmails(sent).filter((message) => message.to === email);
    expect(messages).toHaveLength(1);
    const message = defined(messages[0], 'the reset email');
    const url = defined(/: (https:\S+)/.exec(message.text)?.[1], 'the link of the text part');
    return { message, url, token: tokenOf(url) };
  }

  function openLink(url: string) {
    return call(harness.app, 'GET', url.slice(testSettings.baseURL.length), { origin: '' });
  }

  function reset(token: string, app = harness.app) {
    return call(app, 'POST', '/auth/reset-password', { body: { token, newPassword } });
  }

  function signIn(email: string, withPassword: string) {
    return call(harness.app, 'POST', '/auth/sign-in/email', {
      body: { email, password: withPassword },
    });
  }

  async function hasSession(cookie: string) {
    const response = await call(harness.app, 'GET', '/auth/get-session', { cookie, origin: '' });
    return (await response.json()) !== null;
  }

  async function codeOf(response: Response) {
    return ((await response.json()) as { code?: string }).code;
  }

  async function resetRowsOf(userId: string) {
    const { rows } = await database.pool.query<{ identifier: string; seconds: number }>(
      `SELECT identifier, extract(epoch FROM expires_at - created_at)::int AS seconds
       FROM verification WHERE value = $1 AND identifier LIKE 'reset-password:%'`,
      [userId],
    );
    return rows;
  }

  async function credentialsOf(userId: string) {
    const { rows } = await database.pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM account WHERE user_id = $1 AND provider_id = 'credential'`,
      [userId],
    );
    return Number(rows[0]?.n);
  }

  it('sets a new password through the emailed link and revokes every session', async () => {
    const email = 'reset-ok@example.test';
    const { cookie, userId } = await signUp(email);
    const other = defined(sessionCookie(await signIn(email, password)), 'a second session');

    const requested = await requestReset(email);

    expect(requested.status).toBe(200);
    expect(await requested.json()).toEqual(genericBody);
    const { message, url, token } = emailedLink(email);
    expect(url).toBe(
      `${testSettings.baseURL}/auth/reset-password/${token}?callbackURL=${encodeURIComponent(redirectTo)}`,
    );
    expect(message.html).toContain(`href="${escapeHtml(url)}"`);
    // Valid for 1 hour.
    expect(await resetRowsOf(userId)).toEqual([
      { identifier: `reset-password:${token}`, seconds: 3600 },
    ]);

    const opened = await openLink(url);
    expect(opened.status).toBe(302);
    expect(opened.headers.get('Location')).toBe(`${redirectTo}?token=${token}`);

    const done = await reset(token);
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ status: true });

    expect((await signIn(email, password)).status).toBe(401);
    expect((await signIn(email, newPassword)).status).toBe(200);
    expect(await hasSession(cookie)).toBe(false);
    expect(await hasSession(other)).toBe(false);
    // Single use.
    const again = await reset(token);
    expect(again.status).toBe(400);
    expect(await codeOf(again)).toBe('INVALID_TOKEN');
    expect(logs.raw()).not.toContain(token);
  });

  it('lets only one of two concurrent resets spend the same token', async () => {
    const email = 'reset-concurrent@example.test';
    await signUp(email);
    await requestReset(email);
    const { token } = emailedLink(email);

    // The barrier, on its own connection: a lock on the token row holds the resets at the
    // consumption, so both are in flight before the token is spent.
    const barrier = new pg.Client({ ...testServer(), database: database.name });
    await barrier.connect();
    try {
      await barrier.query('BEGIN');
      await barrier.query('SELECT 1 FROM verification WHERE identifier = $1 FOR UPDATE', [
        `reset-password:${token}`,
      ]);
      const both = Promise.all([reset(token), reset(token)]);
      await vi.waitFor(
        async () => {
          const { rows } = await barrier.query<{ waiting: boolean }>(
            'SELECT count(*) > 0 AS waiting FROM pg_locks WHERE NOT granted',
          );
          expect(rows[0]?.waiting).toBe(true);
        },
        { timeout: 3_000 },
      );
      await barrier.query('ROLLBACK');

      const responses = await both;
      expect(responses.map((response) => response.status).sort((a, b) => a - b)).toEqual([
        200, 400,
      ]);
      const refused = defined(
        responses.find((response) => response.status === 400),
        'the refused reset',
      );
      expect(await codeOf(refused)).toBe('INVALID_TOKEN');
    } finally {
      await barrier.end();
    }
  });

  it('answers an unknown address as a known one, and sends nothing', async () => {
    await signUp('reset-known@example.test');

    const known = await requestReset('reset-known@example.test');
    const unknown = await requestReset('reset-unknown@example.test');

    expect(unknown.status).toBe(known.status);
    expect(await unknown.json()).toEqual(await known.json());
    expect(resetEmails().map((message) => message.to)).toEqual(['reset-known@example.test']);
  });

  it.each([
    ['pt-BR,pt;q=0.9,en;q=0.8', 'Redefina sua senha da CertLab', 'reset-pt-br@example.test'],
    ['pt', 'Redefina sua senha da CertLab', 'reset-pt@example.test'],
    ['en-US,en;q=0.9', 'Reset your CertLab password', 'reset-en-us@example.test'],
    ['fr-FR,fr;q=0.9', 'Reset your CertLab password', 'reset-fr@example.test'],
    [undefined, 'Reset your CertLab password', 'reset-no-language@example.test'],
  ])(
    'writes the email for Accept-Language %j with the subject %j',
    async (language, subject, email) => {
      await signUp(email);

      expect((await requestReset(email, language === undefined ? {} : { language })).status).toBe(
        200,
      );

      const { message } = emailedLink(email);
      expect(message.subject).toBe(subject);
    },
  );

  describe('an account without a password', () => {
    it('gets the generic answer, with no token and no email', async () => {
      const email = 'reset-oauth-only@example.test';
      const userId = await oauthOnlyUser(email);

      const response = await requestReset(email);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(genericBody);
      expect(await resetRowsOf(userId)).toEqual([]);
      expect(harness.email.sent).toEqual([]);
    });

    // Every way the endpoint accepts a token: the body one, or the query one when the body one is
    // missing or empty.
    it.each([
      ['in the body', 'body', ''],
      ['in the query', 'none', 'query'],
      ['in the query, with an empty body token', 'empty', 'query'],
      ['in the body and the query', 'body', 'query'],
      ['in the body, with an empty query token', 'body', 'empty'],
    ] as const)(
      'cannot get a password from a token inserted for it, %s',
      async (_, inBody, inQuery) => {
        const token = `sentinel-oauth-token-${inBody}-${inQuery}`;
        const userId = await oauthOnlyUser(`reset-${inBody}-${inQuery || 'none'}@example.test`);
        await database.pool.query(
          `INSERT INTO verification (id, identifier, value, expires_at)
         VALUES ($1, $2, $3, now() + interval '1 hour')`,
          [`verification-${token}`, `reset-password:${token}`, userId],
        );
        const value = (where: string) => (where === 'empty' ? '' : token);
        const query = inQuery === '' ? '' : `?token=${value(inQuery)}`;

        const response = await call(harness.app, 'POST', `/auth/reset-password${query}`, {
          body: { newPassword, ...(inBody === 'none' ? {} : { token: value(inBody) }) },
        });

        expect(response.status).toBe(400);
        expect(await codeOf(response)).toBe('INVALID_TOKEN');
        expect(await credentialsOf(userId)).toBe(0);
      },
    );
  });

  describe('a token that does not work', () => {
    it.each(['unknown', 'expired'])(
      'redirects with an error and refuses a reset when %s',
      async (kind) => {
        const email = `reset-${kind}@example.test`;
        const { userId } = await signUp(email);
        await requestReset(email);
        const { url, token } = emailedLink(email);
        if (kind === 'expired') {
          await database.pool.query(
            `UPDATE verification SET expires_at = now() - interval '1 second' WHERE value = $1`,
            [userId],
          );
        }
        const used = kind === 'unknown' ? 'sentinel-unknown-token' : token;

        const opened = await openLink(url.replace(token, used));
        const response = await reset(used);

        expect(opened.status).toBe(302);
        expect(opened.headers.get('Location')).toBe(`${redirectTo}?error=INVALID_TOKEN`);
        expect(response.status).toBe(400);
        expect(await codeOf(response)).toBe('INVALID_TOKEN');
        expect((await signIn(email, password)).status).toBe(200);
      },
    );

    it.each([
      ['missing', {}],
      ['empty', { redirectTo: '' }],
    ])('leads to the reset page of the Web UI when the destination is %s', async (kind, extra) => {
      const email = `reset-destination-${kind}@example.test`;
      await signUp(email);

      const response = await call(harness.app, 'POST', '/auth/request-password-reset', {
        body: { email, ...extra },
      });

      expect(response.status).toBe(200);
      const { url, token } = emailedLink(email);
      const opened = await openLink(url);
      expect(opened.status).toBe(302);
      expect(opened.headers.get('Location')).toBe(`${trustedOrigin}/reset-password?token=${token}`);
    });

    it('is never issued for a destination outside the trusted origins', async () => {
      const email = 'reset-untrusted@example.test';
      await signUp(email);

      const response = await call(harness.app, 'POST', '/auth/request-password-reset', {
        body: { email, redirectTo: `${untrustedOrigin}/reset-password` },
      });

      expect(response.status).toBe(403);
      expect(await codeOf(response)).toBe('INVALID_REDIRECT_URL');
      expect(resetEmails()).toEqual([]);
    });
  });

  it('keeps the generic answer and logs no link when the send fails', async () => {
    const email = 'reset-send-failure@example.test';
    await signUp(email);
    const send = vi
      .spyOn(harness.email, 'send')
      .mockRejectedValue(new EmailSendError('MessageRejected'));

    const response = await requestReset(email);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(genericBody);
    const message = defined(send.mock.calls[0]?.[0], 'the attempted email');
    const token = tokenOf(message.text);
    expect(logs.lines()).toContainEqual(
      expect.objectContaining({
        source: 'better-auth',
        errorType: 'EmailSendError',
        causeType: 'MessageRejected',
      }),
    );
    expect(logs.raw()).not.toContain(token);
    expect(logs.raw()).not.toContain(email);
  });

  describe('a failure while the new password is written', () => {
    async function withFailingPasswordUpdate(run: () => Promise<void>) {
      await database.pool.query(`
        CREATE FUNCTION test_fail_password() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'injected failure'; END $$;
        CREATE TRIGGER test_fail_password BEFORE UPDATE OF password ON account
          FOR EACH ROW EXECUTE FUNCTION test_fail_password();
      `);
      try {
        await run();
      } finally {
        await database.pool.query(`
          DROP TRIGGER test_fail_password ON account;
          DROP FUNCTION test_fail_password();
        `);
      }
    }

    /** Requests a reset, then fails its password update; returns what is left to check. */
    async function failedReset(email: string, { app, email: transport } = harness) {
      const { cookie } = await signUp(email, { app, email: transport });
      await requestReset(email, { app });
      const { token } = emailedLink(email, transport.sent);
      await withFailingPasswordUpdate(async () => {
        expect((await reset(token, app)).status).toBe(500);
      });
      return { cookie, token };
    }

    it('keeps the token, the sessions and the old password; a retry works', async () => {
      const email = 'reset-rollback@example.test';
      const { cookie, token } = await failedReset(email);

      expect(await hasSession(cookie)).toBe(true);
      expect((await signIn(email, password)).status).toBe(200);
      const retried = await reset(token);
      expect(retried.status).toBe(200);
      expect((await signIn(email, newPassword)).status).toBe(200);
      expect(logs.raw()).not.toContain(token);
    });

    it('is detected when the adapter runs without transactions', async () => {
      // Without a real transaction the token is consumed on its own: the same check fails.
      const withoutTransactions = createAuthApp(database, {
        logger: logs.logger,
        transaction: false,
      });
      const { token } = await failedReset('reset-no-transaction@example.test', withoutTransactions);

      expect((await reset(token, withoutTransactions.app)).status).toBe(400);
    });
  });

  describe('rate limits', () => {
    it.each([
      [
        '/auth/request-password-reset',
        3,
        { email: 'reset-limit@example.test', redirectTo },
        '192.0.2.58',
      ],
      ['/auth/reset-password', 5, { token: 'sentinel-limit-token', newPassword }, '192.0.2.59'],
    ])(
      'answers the request after %s allows %i in 15 minutes with rate_limited',
      async (path, max, body, ip) => {
        const send = () => call(harness.app, 'POST', path, { ip, body });
        for (let n = 0; n < max; n += 1) expect((await send()).status).not.toBe(429);

        const limited = await send();

        expect(limited.status).toBe(429);
        expect(errorEnvelopeSchema.parse(await limited.json()).error.code).toBe('rate_limited');
        expect(limited.headers.get('Retry-After')).not.toBeNull();
      },
    );
  });
});
