import { createHash } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { issueInvite } from '../src/modules/auth/services/invites';
import {
  call,
  createAuthApp,
  defined,
  migrateTestDatabase,
  rotatedSecret,
  sessionCookie,
  sessionCookieName,
  setsCacheCookie,
  testSettings,
  trustedOrigin,
  untrustedOrigin,
  confirmationPathOf,
  signUpConfirmed,
} from './helpers/auth-harness';
import { withConsumptionBarrier } from './helpers/consumption-barrier';
import { captureLogs } from './helpers/log-capture';
import { createTestDatabase, runDatabaseTests, type TestDatabase } from './helpers/test-database';

// Better Auth with email and password on a disposable PostgreSQL 18, through node-postgres and the
// transactional Drizzle adapter of the runtime (docs/auth-contract.md). Runs when
// CERTLAB_TEST_DATABASE_URL is set, and always in CI. See "Database tests" in docs/api.md.

const password = 'sentinel-password-7f3a9c';
const day = 24 * 60 * 60 * 1000;

let database: TestDatabase;

async function count(table: string, email: string): Promise<number> {
  const { rows } = await database.pool.query<{ n: string }>(
    `SELECT count(*) AS n FROM "${table}" WHERE email = $1`,
    [email],
  );
  return Number(rows[0]?.n);
}

async function inviteState(email: string) {
  const { rows } = await database.pool.query<{ consumed: boolean }>(
    'SELECT consumed_at IS NOT NULL AS consumed FROM stage_invite WHERE email = $1',
    [email],
  );
  return rows.map((row) => row.consumed);
}

function signUpBody(email: string) {
  return { name: 'Tester', email, password };
}

/** The session rows of the user with this email. */
async function sessionRows(email: string) {
  const { rows } = await database.pool.query<{ token: string; expires_at: Date }>(
    `SELECT s.token, s.expires_at FROM session s JOIN "user" u ON u.id = s.user_id WHERE u.email = $1`,
    [email],
  );
  return rows;
}

/** The session token that a `name=value` session cookie carries: the value is `<token>.<signature>`. */
function tokenOf(cookie: string) {
  return defined(
    decodeURIComponent(cookie.slice(cookie.indexOf('=') + 1)).split('.')[0],
    'the session token',
  );
}

/** A confirmed password account, signed in; returns its session cookie. */
async function signUp(
  harness: Pick<ReturnType<typeof createAuthApp>, 'app' | 'email'>,
  email: string,
) {
  const { token } = await issueInvite(database.pool, email);
  return await signUpConfirmed(harness, signUpBody(email), { invite: token });
}

describe.skipIf(!runDatabaseTests)('Better Auth with email and password', () => {
  let logs: ReturnType<typeof captureLogs>;
  let app: ReturnType<typeof createAuthApp>['app'];
  let mail: ReturnType<typeof createAuthApp>['email'];

  beforeAll(async () => {
    database = await createTestDatabase();
    await migrateTestDatabase(database);
  });

  afterAll(async () => {
    await database.drop();
  });

  beforeEach(() => {
    logs = captureLogs();
    ({ app, email: mail } = createAuthApp(database, { logger: logs.logger }));
  });

  describe('sign-up with an invite', () => {
    it('creates the account and consumes the invite; the session waits for the confirmation', async () => {
      const email = 'valid@example.test';
      const { token } = await issueInvite(database.pool, 'Valid@Example.test ');

      const signUpResponse = await call(app, 'POST', '/auth/sign-up/email', {
        body: signUpBody(email),
        invite: token,
      });

      expect(signUpResponse.status).toBe(200);
      expect(signUpResponse.headers.getSetCookie()).toEqual([]);
      expect(await count('user', email)).toBe(1);
      expect(await inviteState(email)).toEqual([true]);

      expect((await call(app, 'GET', confirmationPathOf(mail.sent, email))).status).toBe(302);
      const response = await call(app, 'POST', '/auth/sign-in/email', {
        body: { email, password: signUpBody(email).password },
      });
      expect(response.status).toBe(200);
      // Host-only (no Domain), Secure, HttpOnly, SameSite=Lax, 7 days, prefixed per environment.
      const header = response.headers
        .getSetCookie()
        .find((value) => value.startsWith(`${sessionCookieName}=`));
      expect(header).toMatch(/; Max-Age=604800; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
      expect(header).not.toMatch(/domain=/i);
      // No cookie cache (D4).
      expect(setsCacheCookie(response.headers)).toBe(false);
    });

    it.each([
      ['no invite', undefined, 'none@example.test', 'none@example.test'],
      ['a wrong token', 'wrong-token', 'wrong@example.test', 'wrong@example.test'],
      ['a token issued for another email', 'issued', 'other@example.test', 'owner@example.test'],
    ])(
      'refuses %s with no user, as a success would answer',
      async (_case, token, email, invited) => {
        const issued = await issueInvite(database.pool, invited);

        const response = await call(app, 'POST', '/auth/sign-up/email', {
          body: signUpBody(email),
          ...(token === undefined ? {} : { invite: token === 'issued' ? issued.token : token }),
        });

        // With email verification, Better Auth 1.7.30 answers a refused sign-up with the generic
        // body of a success, so the answer does not tell whether the email has an account. No user
        // is created and no email is sent.
        expect(response.status).toBe(200);
        expect(Object.keys((await response.json()) as object)).toEqual(['user']);
        expect(response.headers.getSetCookie()).toEqual([]);
        expect(await count('user', email)).toBe(0);
        expect(mail.sent.filter((message) => message.to === email)).toEqual([]);
        expect(await inviteState(invited)).toEqual([false]);
      },
    );

    it('refuses an expired invite', async () => {
      const email = 'expired@example.test';
      const { token } = await issueInvite(database.pool, email, new Date(Date.now() - 8 * day));

      const response = await call(app, 'POST', '/auth/sign-up/email', {
        body: signUpBody(email),
        invite: token,
      });

      expect(response.status).toBe(200);
      expect(await count('user', email)).toBe(0);
    });

    it('refuses an invite that was already consumed', async () => {
      const email = 'consumed@example.test';
      const { token } = await issueInvite(database.pool, email);
      expect(
        (await call(app, 'POST', '/auth/sign-up/email', { body: signUpBody(email), invite: token }))
          .status,
      ).toBe(200);
      await database.pool.query('DELETE FROM "user" WHERE email = $1', [email]);

      const again = await call(app, 'POST', '/auth/sign-up/email', {
        body: signUpBody(email),
        invite: token,
      });

      expect(again.status).toBe(200);
      expect(await count('user', email)).toBe(0);
    });

    it('creates one account when the same invite is used twice in parallel', async () => {
      const email = 'parallel@example.test';
      const { token } = await issueInvite(database.pool, email);
      const responses = await withConsumptionBarrier(database, () =>
        Promise.all(
          [1, 2].map(() =>
            call(app, 'POST', '/auth/sign-up/email', { body: signUpBody(email), invite: token }),
          ),
        ),
      );

      // Both answer the generic 200; only one creates the account.
      expect(responses.map((response) => response.status)).toEqual([200, 200]);
      expect(await count('user', email)).toBe(1);
      expect(await inviteState(email)).toEqual([true]);
    });

    describe('a failure after the consumption', () => {
      const email = 'rollback@example.test';

      /**
       * Consumes a fresh invite, then fails the user insert in the same transaction with an
       * injected database error, and reports what stayed. Without an argument the app uses the
       * default of createAuth, the one the runtime uses; only the negative control passes `false`.
       */
      async function failAfterConsumption(transaction?: false) {
        await database.pool.query('DELETE FROM stage_invite WHERE email = $1', [email]);
        const { token } = await issueInvite(database.pool, email);
        await database.pool.query(`
          CREATE FUNCTION test_fail_user_insert() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'injected failure'; END $$;
          CREATE TRIGGER test_fail_user_insert BEFORE INSERT ON "user"
            FOR EACH ROW EXECUTE FUNCTION test_fail_user_insert();
        `);
        try {
          const { app: subject } = createAuthApp(database, {
            logger: logs.logger,
            ...(transaction === undefined ? {} : { transaction }),
          });
          const response = await call(subject, 'POST', '/auth/sign-up/email', {
            body: signUpBody(email),
            invite: token,
          });
          return {
            status: response.status,
            users: await count('user', email),
            inviteConsumed: (await inviteState(email))[0],
          };
        } finally {
          await database.pool.query(`
            DROP TRIGGER test_fail_user_insert ON "user";
            DROP FUNCTION test_fail_user_insert();
          `);
        }
      }

      /** The rollback rule: no user and the invite still unconsumed. */
      const rolledBack = (result: { users: number; inviteConsumed: boolean | undefined }) =>
        result.users === 0 && result.inviteConsumed === false;

      it('rolls the invite consumption back with the default of the runtime', async () => {
        const result = await failAfterConsumption();

        expect(result.status).toBe(422);
        expect(rolledBack(result)).toBe(true);
      });

      it('is detected when the adapter runs without transactions', async () => {
        const result = await failAfterConsumption(false);

        // Without a real transaction the consumption commits on its own: the same check fails.
        expect(result.status).toBe(422);
        expect(result.inviteConsumed).toBe(true);
        expect(rolledBack(result)).toBe(false);
      });
    });
  });

  describe('sign-up with AUTH_REQUIRE_INVITE=false', () => {
    it('creates a pending account without an invite and opens no session', async () => {
      const email = 'open@example.test';
      const open = createAuthApp(database, { logger: logs.logger, requireInvite: false });

      const response = await call(open.app, 'POST', '/auth/sign-up/email', {
        body: signUpBody(email),
      });

      expect(response.status).toBe(200);
      expect(await count('user', email)).toBe(1);
      expect(
        response.headers.getSetCookie().some((value) => value.startsWith(`${sessionCookieName}=`)),
      ).toBe(false);
      // The confirmation link, then sign-in (test/email-verification.database.test.ts).
      expect(open.email.sent.map((message) => message.to)).toEqual([email]);
    });
  });

  describe('sign-in, session and sign-out', () => {
    it('signs in with the right password and refuses a wrong one', async () => {
      const email = 'signin@example.test';
      await signUp({ app, email: mail }, email);

      const ok = await call(app, 'POST', '/auth/sign-in/email', { body: { email, password } });
      expect(ok.status).toBe(200);
      expect(sessionCookie(ok)).toBeDefined();
      expect(setsCacheCookie(ok.headers)).toBe(false);

      for (const body of [
        { email, password: 'not-the-password' },
        { email: 'unknown@example.test', password },
      ]) {
        const refused = await call(app, 'POST', '/auth/sign-in/email', { body });
        expect(refused.status).toBe(401);
        expect(await refused.json()).toMatchObject({ code: 'INVALID_EMAIL_OR_PASSWORD' });
        expect(refused.headers.getSetCookie()).toEqual([]);
      }
    });

    it('reads the session of the cookie, and none without one', async () => {
      const email = 'session@example.test';
      const cookie = await signUp({ app, email: mail }, email);

      const response = await call(app, 'GET', '/auth/get-session', { cookie, origin: '' });
      const body = (await response.json()) as {
        user: { email: string };
        session: { expiresAt: string };
      };
      expect(response.status).toBe(200);
      expect(body.user.email).toBe(email);
      // 7 days (D4).
      expect(new Date(body.session.expiresAt).getTime() - Date.now()).toBeGreaterThan(
        7 * day - 60_000,
      );

      const anonymous = await call(app, 'GET', '/auth/get-session', { origin: '' });
      expect(anonymous.status).toBe(200);
      expect(await anonymous.json()).toBeNull();
    });

    it('refreshes the session once a day of use and treats an expired one as none', async () => {
      const email = 'refresh@example.test';
      const cookie = await signUp({ app, email: mail }, email);
      const expiry = async () => {
        const { rows } = await database.pool.query<{ expires_at: Date }>(
          `SELECT s.expires_at FROM session s JOIN "user" u ON u.id = s.user_id WHERE u.email = $1`,
          [email],
        );
        return rows[0]?.expires_at.getTime() ?? 0;
      };
      const setExpiry = (at: number) =>
        database.pool.query(
          `UPDATE session SET expires_at = $2 FROM "user" u WHERE u.id = session.user_id AND u.email = $1`,
          [email, new Date(at)],
        );

      // Refreshed less than a day ago: unchanged.
      await setExpiry(Date.now() + 7 * day - 60 * 60 * 1000);
      const before = await expiry();
      await call(app, 'GET', '/auth/get-session', { cookie, origin: '' });
      expect(await expiry()).toBe(before);

      // Refreshed two days ago: slides to 7 days from now.
      await setExpiry(Date.now() + 5 * day);
      await call(app, 'GET', '/auth/get-session', { cookie, origin: '' });
      expect(await expiry()).toBeGreaterThan(Date.now() + 7 * day - 60_000);

      // Expired: no session.
      await setExpiry(Date.now() - 1000);
      const expired = await call(app, 'GET', '/auth/get-session', { cookie, origin: '' });
      expect(await expired.json()).toBeNull();
    });

    it('revokes the session on sign-out', async () => {
      const email = 'signout@example.test';
      const cookie = await signUp({ app, email: mail }, email);

      const response = await call(app, 'POST', '/auth/sign-out', { cookie });

      expect(response.status).toBe(200);
      expect(
        response.headers.getSetCookie().find((value) => value.startsWith(`${sessionCookieName}=`)),
      ).toMatch(/^__Secure-certlab-test\.session_token=; Max-Age=0;/);
      const { rows } = await database.pool.query(
        `SELECT 1 FROM session s JOIN "user" u ON u.id = s.user_id WHERE u.email = $1`,
        [email],
      );
      expect(rows).toEqual([]);
      const after = await call(app, 'GET', '/auth/get-session', { cookie, origin: '' });
      expect(await after.json()).toBeNull();
    });

    it('answers an error and keeps the session when the revocation fails, then revokes on a retry', async () => {
      const email = 'signout-failure@example.test';
      const cookie = await signUp({ app, email: mail }, email);
      // The database error carries the session token and a sentinel, as an adapter error can.
      await database.pool.query(`
        CREATE FUNCTION test_fail_session_delete() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'sentinel-revocation-failure %', OLD.token; END $$;
        CREATE TRIGGER test_fail_session_delete BEFORE DELETE ON session
          FOR EACH ROW EXECUTE FUNCTION test_fail_session_delete();
      `);
      const processOutput: string[] = [];
      const record = (...args: unknown[]) => {
        processOutput.push(
          args.map((arg) => (arg instanceof Error ? arg.stack : String(arg))).join(' '),
        );
        return true;
      };
      const spies = [
        vi.spyOn(process.stderr, 'write').mockImplementation(record),
        vi.spyOn(process.stdout, 'write').mockImplementation(record),
        ...(['error', 'warn', 'log', 'info', 'debug'] as const).map((method) =>
          vi.spyOn(console, method).mockImplementation(record),
        ),
      ];
      let failed: Response;
      try {
        failed = await call(app, 'POST', '/auth/sign-out', { cookie });
      } finally {
        for (const spy of spies) spy.mockRestore();
        await database.pool.query(`
          DROP TRIGGER test_fail_session_delete ON session;
          DROP FUNCTION test_fail_session_delete();
        `);
      }

      // Only fixed events with the error type reach the application log. The router of the library
      // writes the error it receives to the console, which is now the fixed revocation error. No
      // database text and no session token reach either.
      const token = tokenOf(cookie);
      for (const output of [logs.raw(), processOutput.join('\n')]) {
        expect(output).not.toContain('sentinel-revocation-failure');
        expect(output).not.toContain(token);
      }
      expect(processOutput).toHaveLength(1);
      expect(processOutput[0]).toContain(
        'SessionRevocationError: The session could not be revoked.',
      );
      expect(
        logs
          .lines()
          .filter((line) => line.source === 'better-auth')
          .map((line) => [line.msg, line.errorType]),
      ).toEqual([
        ['auth library message', 'DrizzleQueryError'],
        ['auth library message', 'SessionRevocationError'],
      ]);

      // A sanitized error, the cookie kept and the session still valid: the client can repeat.
      expect(failed.status).toBe(500);
      expect(await failed.text()).toBe('');
      expect(failed.headers.getSetCookie()).toEqual([]);
      expect(await sessionRows(email)).toHaveLength(1);
      const still = await call(app, 'GET', '/auth/get-session', { cookie, origin: '' });
      expect(await still.json()).not.toBeNull();

      const retry = await call(app, 'POST', '/auth/sign-out', { cookie });
      expect(retry.status).toBe(200);
      expect(
        retry.headers.getSetCookie().find((value) => value.startsWith(`${sessionCookieName}=`)),
      ).toMatch(/^__Secure-certlab-test\.session_token=; Max-Age=0;/);
      expect(await sessionRows(email)).toEqual([]);
      const after = await call(app, 'GET', '/auth/get-session', { cookie, origin: '' });
      expect(await after.json()).toBeNull();
    });

    it('applies the trusted origins before the handler, where the library is wider', async () => {
      const email = 'origin-policy@example.test';
      const cookie = await signUp({ app, email: mail }, email);

      // Better Auth 1.7.30 alone trusts its own baseURL, and falls back to Referer without Origin.
      for (const [origin, headers, code] of [
        [testSettings.baseURL, {}, 'INVALID_ORIGIN'],
        ['', { Referer: `${trustedOrigin}/` }, 'MISSING_OR_NULL_ORIGIN'],
        ['null', {}, 'MISSING_OR_NULL_ORIGIN'],
      ] as const) {
        const response = await call(app, 'POST', '/auth/sign-out', { cookie, origin, headers });
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({
          code,
          message: code === 'INVALID_ORIGIN' ? 'Invalid origin' : 'Missing or null Origin',
        });
        expect(response.headers.getSetCookie()).toEqual([]);
      }
      expect(await sessionRows(email)).toHaveLength(1);

      // The trusted origin passes, and the checks of the library stay on behind the mount.
      const { auth } = createAuthApp(database, { logger: logs.logger });
      const direct = await auth.handler(
        new Request(`${testSettings.baseURL}/auth/sign-out`, {
          method: 'POST',
          headers: { Cookie: cookie, Origin: untrustedOrigin },
        }),
      );
      expect(direct.status).toBe(403);
      expect(await direct.json()).toEqual({ code: 'INVALID_ORIGIN', message: 'Invalid origin' });
      const allowed = await call(app, 'POST', '/auth/sign-out', { cookie });
      expect(allowed.status).toBe(200);
      expect(await sessionRows(email)).toEqual([]);
    });

    it('keeps the session when the sign-out body is invalid', async () => {
      const email = 'signout-invalid@example.test';
      const cookie = await signUp({ app, email: mail }, email);

      const rejected = await call(app, 'POST', '/auth/sign-out', {
        cookie,
        body: { disableRedirect: 'yes' },
      });

      expect(rejected.status).toBe(400);
      expect(rejected.headers.getSetCookie()).toEqual([]);
      expect(await sessionRows(email)).toHaveLength(1);
      const still = await call(app, 'GET', '/auth/get-session', { cookie, origin: '' });
      expect(await still.json()).not.toBeNull();
    });

    it('accepts only return destinations on the trusted origins, before the session changes', async () => {
      const email = 'destination@example.test';
      const cookie = await signUp({ app, email: mail }, email);
      const refused = { code: 'INVALID_CALLBACK_URL', message: 'Invalid callbackURL' };
      const signIn = (callbackURL: string) =>
        call(app, 'POST', '/auth/sign-in/email', { body: { email, password, callbackURL } });

      // The API origin, which Better Auth 1.7.30 alone accepts, and another origin: refused with
      // the code of the library, with a trusted Origin and no new session.
      for (const callbackURL of [`${testSettings.baseURL}/done`, 'https://elsewhere.test/done']) {
        const response = await signIn(callbackURL);
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual(refused);
        expect(response.headers.getSetCookie()).toEqual([]);
      }
      expect(await sessionRows(email)).toHaveLength(1);

      // The trusted Web origin and a relative path pass; the library still refuses `//host`.
      const web = await signIn(`${trustedOrigin}/home`);
      expect(web.status).toBe(200);
      expect(web.headers.get('Location')).toBe(`${trustedOrigin}/home`);
      expect(await web.json()).toMatchObject({ url: `${trustedOrigin}/home` });
      expect((await signIn('/home')).status).toBe(200);
      // A trusted destination with a Unicode path is written to Location percent-encoded, and the
      // client gets the new session.
      const before = (await sessionRows(email)).length;
      const unicode = await signIn(`${trustedOrigin}/início/日本?nome=José`);
      expect(unicode.status).toBe(200);
      expect(unicode.headers.get('Location')).toBe(
        `${trustedOrigin}/in%C3%ADcio/%E6%97%A5%E6%9C%AC?nome=Jos%C3%A9`,
      );
      expect(await unicode.json()).toMatchObject({
        url: `${trustedOrigin}/in%C3%ADcio/%E6%97%A5%E6%9C%AC?nome=Jos%C3%A9`,
      });
      expect(sessionCookie(unicode)).toBeDefined();
      expect(await sessionRows(email)).toHaveLength(before + 1);
      // The same for a relative path, which stays relative.
      const relative = await signIn('/início/日本?nome=José');
      expect(relative.status).toBe(200);
      expect(relative.headers.get('Location')).toBe(
        '/in%C3%ADcio/%E6%97%A5%E6%9C%AC?nome=Jos%C3%A9',
      );
      expect(await relative.json()).toMatchObject({
        url: '/in%C3%ADcio/%E6%97%A5%E6%9C%AC?nome=Jos%C3%A9',
      });
      expect(sessionCookie(relative)).toBeDefined();
      expect(await sessionRows(email)).toHaveLength(before + 2);
      // A relative path that the library accepts but that encodes to `//host`: refused before any
      // session or cookie.
      const escaping = await signIn('/início/..//elsewhere.test/home');
      expect(escaping.status).toBe(403);
      expect(await escaping.json()).toEqual(refused);
      expect(escaping.headers.getSetCookie()).toEqual([]);
      expect(escaping.headers.get('Location')).toBeNull();
      expect(await sessionRows(email)).toHaveLength(before + 2);
      const protocolRelative = await signIn('//elsewhere.test/home');
      expect(protocolRelative.status).toBe(403);
      expect(await protocolRelative.json()).toEqual(refused);

      // The same rule on sign-up (the invite stays unconsumed) and on sign-out (the session stays).
      const newEmail = 'destination-new@example.test';
      const { token } = await issueInvite(database.pool, newEmail);
      const signedUp = await call(app, 'POST', '/auth/sign-up/email', {
        body: { ...signUpBody(newEmail), callbackURL: `${testSettings.baseURL}/done` },
        invite: token,
      });
      expect(signedUp.status).toBe(403);
      expect(await signedUp.json()).toEqual(refused);
      expect(await count('user', newEmail)).toBe(0);
      expect(await inviteState(newEmail)).toEqual([false]);
      const signedOut = await call(app, 'POST', '/auth/sign-out', {
        cookie,
        body: { callbackURL: `${testSettings.baseURL}/done` },
      });
      expect(signedOut.status).toBe(403);
      expect(await signedOut.json()).toEqual(refused);
      expect(
        await (await call(app, 'GET', '/auth/get-session', { cookie, origin: '' })).json(),
      ).not.toBeNull();
    });

    it.each([
      ['omitted', undefined],
      ['true', true],
      ['false', false],
    ])(
      'gives a 7-day session that refreshes with rememberMe %s on sign-in',
      async (name, rememberMe) => {
        const email = `remember-${name}@example.test`;
        const option = rememberMe === undefined ? {} : { rememberMe };
        const { token } = await issueInvite(database.pool, email);
        const signedUp = await call(app, 'POST', '/auth/sign-up/email', {
          body: { ...signUpBody(email), ...option },
          invite: token,
        });
        expect(signedUp.headers.getSetCookie()).toEqual([]);
        await call(app, 'GET', confirmationPathOf(mail.sent, email));
        const signedIn = await call(app, 'POST', '/auth/sign-in/email', {
          body: { email, password, ...option },
        });

        expect(signedIn.status).toBe(200);
        // A persistent cookie of 7 days, and no `dont_remember` cookie that stops the refresh.
        const cookies = signedIn.headers.getSetCookie();
        expect(cookies.find((value) => value.startsWith(`${sessionCookieName}=`))).toMatch(
          /; Max-Age=604800;/,
        );
        expect(cookies.some((value) => (value.split('=')[0] ?? '').includes('dont_remember'))).toBe(
          false,
        );
        const rows = await sessionRows(email);
        expect(rows).toHaveLength(1);
        expect(
          defined(rows[0], 'the session row').expires_at.getTime() - Date.now(),
        ).toBeGreaterThan(7 * day - 60_000);

        // Used two days after the last refresh, the session slides to 7 days from now.
        const cookie = defined(sessionCookie(signedIn), 'a session cookie');
        await database.pool.query(`UPDATE session SET expires_at = $2 WHERE token = $1`, [
          tokenOf(cookie),
          new Date(Date.now() + 5 * day),
        ]);
        await call(app, 'GET', '/auth/get-session', { cookie, origin: '' });
        const refreshed = (await sessionRows(email)).find((row) => row.token === tokenOf(cookie));
        expect(defined(refreshed, 'the session').expires_at.getTime()).toBeGreaterThan(
          Date.now() + 7 * day - 60_000,
        );
      },
    );

    it('rejects a cookie-bearing mutation without a trusted Origin', async () => {
      const email = 'origin@example.test';
      const cookie = await signUp({ app, email: mail }, email);

      for (const origin of [untrustedOrigin, '']) {
        const response = await call(app, 'POST', '/auth/sign-out', { cookie, origin });
        expect(response.status).toBe(403);
        expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
      }
      const still = await call(app, 'GET', '/auth/get-session', { cookie, origin: '' });
      expect(await still.json()).not.toBeNull();
    });

    it('rejects a sign-in from an untrusted Origin', async () => {
      const email = 'untrusted@example.test';
      await signUp({ app, email: mail }, email);

      const response = await call(app, 'POST', '/auth/sign-in/email', {
        body: { email, password },
        origin: untrustedOrigin,
      });

      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'INVALID_ORIGIN' });
      expect(response.headers.getSetCookie()).toEqual([]);
    });

    it('keeps the session token only in the signed cookie, out of every body', async () => {
      const email = 'body-token@example.test';
      const { token } = await issueInvite(database.pool, email);
      const signUpResponse = await call(app, 'POST', '/auth/sign-up/email', {
        body: signUpBody(email),
        invite: token,
      });
      await call(app, 'GET', confirmationPathOf(mail.sent, email));
      const signInResponse = await call(app, 'POST', '/auth/sign-in/email', {
        body: { email, password },
      });
      const cookie = defined(sessionCookie(signInResponse), 'a session cookie');
      const sessionResponse = await call(app, 'GET', '/auth/get-session', { cookie, origin: '' });

      // Better Auth 1.7.30 puts the session token in these bodies; the mount removes it and
      // keeps the rest, the status and the content type.
      const signUpBodyJson = (await signUpResponse.json()) as Record<string, unknown>;
      const signInBodyJson = (await signInResponse.json()) as Record<string, unknown>;
      const sessionBody = (await sessionResponse.json()) as {
        session: Record<string, unknown>;
        user: { email: string };
      };
      expect(signUpResponse.status).toBe(200);
      expect(Object.keys(signUpBodyJson)).toEqual(['user']);
      expect(signInResponse.status).toBe(200);
      expect(Object.keys(signInBodyJson).sort()).toEqual(['redirect', 'user']);
      expect(sessionResponse.status).toBe(200);
      expect(sessionBody.user.email).toBe(email);
      expect(sessionBody.session).toHaveProperty('expiresAt');
      expect(sessionBody.session).not.toHaveProperty('token');
      for (const response of [signUpResponse, signInResponse, sessionResponse]) {
        expect(response.headers.get('Content-Type')).toMatch(/^application\/json/);
      }

      // The cookie is `<token>.<signature>`. The token alone, as a cookie or a bearer header,
      // opens no session: the bearer plugin is not installed.
      const sessionToken = defined(
        decodeURIComponent(cookie.slice(cookie.indexOf('=') + 1)).split('.')[0],
        'the session token',
      );
      const { rows } = await database.pool.query(`SELECT 1 FROM session WHERE token = $1`, [
        sessionToken,
      ]);
      expect(rows).toHaveLength(1);
      for (const headers of [
        { Cookie: `${sessionCookieName}=${sessionToken}` },
        { Authorization: `Bearer ${sessionToken}` },
      ]) {
        const read = await call(app, 'GET', '/auth/get-session', { origin: '', headers });
        expect(await read.json()).toBeNull();
      }
    });
  });

  describe('rotation of the auth secret', () => {
    it('returns no session for a cookie issued before the secret changed', async () => {
      const email = 'rotation@example.test';
      const cookie = await signUp({ app, email: mail }, email);
      expect(
        await (await call(app, 'GET', '/auth/get-session', { cookie, origin: '' })).json(),
      ).not.toBeNull();

      // A new execution environment reads the new secret; the session row is still there.
      const { app: rotated } = createAuthApp(database, {
        logger: logs.logger,
        secret: rotatedSecret,
      });
      const response = await call(rotated, 'GET', '/auth/get-session', { cookie, origin: '' });

      expect(response.status).toBe(200);
      expect(await response.json()).toBeNull();
    });
  });

  describe('responses and logs', () => {
    it('keeps the password, the invite and the session cookie out of logs and bodies', async () => {
      const email = 'sanitized@example.test';
      const { token } = await issueInvite(database.pool, email);
      const signUpResponse = await call(app, 'POST', '/auth/sign-up/email', {
        body: signUpBody(email),
        invite: token,
      });
      const confirmationPath = confirmationPathOf(mail.sent, email);
      const confirmationToken = defined(
        new URL(confirmationPath, testSettings.baseURL).searchParams.get('token') ?? undefined,
        'the confirmation token',
      );
      const confirmation = await call(app, 'GET', confirmationPath);
      const signInResponse = await call(app, 'POST', '/auth/sign-in/email', {
        body: { email, password },
      });
      const cookie = defined(sessionCookie(signInResponse), 'a session cookie');
      const bodies = [
        await signUpResponse.text(),
        await confirmation.text(),
        await signInResponse.text(),
      ];
      for (const response of [
        await call(app, 'POST', '/auth/sign-up/email', { body: signUpBody(email), invite: token }),
        await call(app, 'POST', '/auth/sign-in/email', {
          body: { email, password: 'wrong-secret-9' },
        }),
        await call(app, 'GET', '/auth/get-session', { cookie, origin: '' }),
        await call(app, 'POST', '/auth/sign-out', { cookie, origin: untrustedOrigin }),
        await call(app, 'POST', '/auth/sign-out', { cookie }),
      ]) {
        bodies.push(await response.text());
      }

      const cookieValue = defined(cookie.split('=')[1], 'a cookie value');
      const raw = logs.raw();
      for (const secret of [
        password,
        'wrong-secret-9',
        token,
        createHash('sha256').update(token).digest('hex'),
        confirmationToken,
        cookieValue,
        decodeURIComponent(cookieValue),
        email,
      ]) {
        expect(raw).not.toContain(secret);
      }
      for (const body of bodies) {
        for (const secret of [password, token, cookieValue, decodeURIComponent(cookieValue)]) {
          expect(body).not.toContain(secret);
        }
      }
      // Every request line has the route pattern, never the path.
      const lines = logs.lines().filter((line) => line.msg === 'request completed');
      expect(lines.map((line) => line.route)).toEqual(Array(8).fill('/auth/*'));
    });

    it('answers a database failure with a 500 that carries no detail', async () => {
      // The rate-limit counter works, so the failure comes from the Better Auth query of the user.
      const empty = await createTestDatabase();
      await migrateTestDatabase(empty);
      await empty.pool.query('DROP TABLE "user" CASCADE');
      try {
        const { app: broken } = createAuthApp(empty, { logger: logs.logger });
        const response = await call(broken, 'POST', '/auth/sign-in/email', {
          body: { email: 'broken@example.test', password },
        });

        expect(response.status).toBe(500);
        expect(await response.text()).toBe('');
        const errors = logs.lines().filter((line) => line.level === 'error');
        expect(errors.map((line) => Object.keys(line).sort())).toContainEqual([
          'errorType',
          'level',
          'msg',
          'source',
          'time',
        ]);
        expect(logs.raw()).not.toMatch(/relation|user"|broken@/);
      } finally {
        await empty.drop();
      }
    });
  });
});
