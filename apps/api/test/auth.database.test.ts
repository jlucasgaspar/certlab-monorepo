import { createHash } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { issueInvite } from '../src/auth/invites';
import {
  call,
  createAuthApp,
  defined,
  migrateTestDatabase,
  rotatedSecret,
  sessionCookie,
  sessionCookieName,
  untrustedOrigin,
} from './helpers/auth-harness';
import { captureLogs } from './helpers/log-capture';
import { createTestDatabase, runDatabaseTests, type TestDatabase } from './helpers/test-database';

// Better Auth with email and password on a disposable PostgreSQL 18, through node-postgres and the
// transactional Drizzle adapter of the runtime (docs/auth-contract.md). Runs when
// CERTLAB_TEST_DATABASE_URL is set, and always in CI. See "Database tests" in apps/api/README.md.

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

async function signUp(app: ReturnType<typeof createAuthApp>['app'], email: string) {
  const { token } = await issueInvite(database.pool, email);
  const response = await call(app, 'POST', '/auth/sign-up/email', {
    body: signUpBody(email),
    invite: token,
  });
  expect(response.status).toBe(200);
  return defined(sessionCookie(response), 'a session cookie');
}

describe.skipIf(!runDatabaseTests)('Better Auth with email and password', () => {
  let logs: ReturnType<typeof captureLogs>;
  let app: ReturnType<typeof createAuthApp>['app'];

  beforeAll(async () => {
    database = await createTestDatabase();
    await migrateTestDatabase(database);
  });

  afterAll(async () => {
    await database.drop();
  });

  beforeEach(() => {
    logs = captureLogs();
    ({ app } = createAuthApp(database, { logger: logs.logger }));
  });

  describe('sign-up with an invite', () => {
    it('creates the account, consumes the invite and sets the session cookie', async () => {
      const email = 'valid@example.test';
      const { token } = await issueInvite(database.pool, 'Valid@Example.test ');

      const response = await call(app, 'POST', '/auth/sign-up/email', {
        body: signUpBody(email),
        invite: token,
      });

      expect(response.status).toBe(200);
      expect(await count('user', email)).toBe(1);
      expect(await inviteState(email)).toEqual([true]);
      // Host-only (no Domain), Secure, HttpOnly, SameSite=Lax, 7 days, prefixed per environment.
      const header = response.headers
        .getSetCookie()
        .find((value) => value.startsWith(`${sessionCookieName}=`));
      expect(header).toMatch(/; Max-Age=604800; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
      expect(header).not.toMatch(/domain=/i);
      // No cookie cache (D4).
      expect(
        response.headers.getSetCookie().some((value) => value.includes('session_data=x')),
      ).toBe(false);
    });

    it.each([
      ['no invite', undefined, 'none@example.test', 'none@example.test'],
      ['a wrong token', 'wrong-token', 'wrong@example.test', 'wrong@example.test'],
      ['a token issued for another email', 'issued', 'other@example.test', 'owner@example.test'],
    ])('refuses %s with SIGN_UP_NOT_ALLOWED and no user', async (_case, token, email, invited) => {
      const issued = await issueInvite(database.pool, invited);

      const response = await call(app, 'POST', '/auth/sign-up/email', {
        body: signUpBody(email),
        ...(token === undefined ? {} : { invite: token === 'issued' ? issued.token : token }),
      });

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        code: 'SIGN_UP_NOT_ALLOWED',
        message: 'Sign-up is not allowed.',
      });
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(await count('user', email)).toBe(0);
      expect(await inviteState(invited)).toEqual([false]);
    });

    it('refuses an expired invite', async () => {
      const email = 'expired@example.test';
      const { token } = await issueInvite(database.pool, email, new Date(Date.now() - 8 * day));

      const response = await call(app, 'POST', '/auth/sign-up/email', {
        body: signUpBody(email),
        invite: token,
      });

      expect(response.status).toBe(403);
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

      expect(again.status).toBe(403);
      expect(await count('user', email)).toBe(0);
    });

    it('creates one account when the same invite is used twice in parallel', async () => {
      const email = 'parallel@example.test';
      const { token } = await issueInvite(database.pool, email);
      // Holds the row lock of the first consumption for a moment, so the second sign-up reaches
      // its conditional update while the first transaction is still open.
      await database.pool.query(`
        CREATE FUNCTION test_slow_consumption() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_sleep(0.5); RETURN NEW; END $$;
        CREATE TRIGGER test_slow_consumption AFTER UPDATE ON stage_invite
          FOR EACH ROW EXECUTE FUNCTION test_slow_consumption();
      `);
      try {
        const responses = await Promise.all(
          [1, 2].map(() =>
            call(app, 'POST', '/auth/sign-up/email', { body: signUpBody(email), invite: token }),
          ),
        );

        expect(responses.map((response) => response.status).sort()).toEqual([200, 403]);
        expect(await count('user', email)).toBe(1);
        expect(await inviteState(email)).toEqual([true]);
      } finally {
        await database.pool.query(`
          DROP TRIGGER test_slow_consumption ON stage_invite;
          DROP FUNCTION test_slow_consumption();
        `);
      }
    });

    describe('a failure after the consumption', () => {
      const email = 'rollback@example.test';

      /**
       * Consumes a fresh invite, then fails the user insert in the same transaction with an
       * injected database error, and reports what stayed.
       */
      async function failAfterConsumption(transaction: boolean) {
        await database.pool.query('DELETE FROM stage_invite WHERE email = $1', [email]);
        const { token } = await issueInvite(database.pool, email);
        await database.pool.query(`
          CREATE FUNCTION test_fail_user_insert() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'injected failure'; END $$;
          CREATE TRIGGER test_fail_user_insert BEFORE INSERT ON "user"
            FOR EACH ROW EXECUTE FUNCTION test_fail_user_insert();
        `);
        try {
          const { app: subject } = createAuthApp(database, { logger: logs.logger, transaction });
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

      it('rolls the invite consumption back with the transactional adapter', async () => {
        const result = await failAfterConsumption(true);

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

  describe('sign-in, session and sign-out', () => {
    it('signs in with the right password and refuses a wrong one', async () => {
      const email = 'signin@example.test';
      await signUp(app, email);

      const ok = await call(app, 'POST', '/auth/sign-in/email', { body: { email, password } });
      expect(ok.status).toBe(200);
      expect(sessionCookie(ok)).toBeDefined();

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
      const cookie = await signUp(app, email);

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
      const cookie = await signUp(app, email);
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
      const cookie = await signUp(app, email);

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

    it('rejects a cookie-bearing mutation without a trusted Origin', async () => {
      const email = 'origin@example.test';
      const cookie = await signUp(app, email);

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
      await signUp(app, email);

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
      const cookie = await signUp(app, email);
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
      const cookie = defined(sessionCookie(signUpResponse), 'a session cookie');
      const bodies = [await signUpResponse.text()];
      for (const response of [
        await call(app, 'POST', '/auth/sign-up/email', { body: signUpBody(email), invite: token }),
        await call(app, 'POST', '/auth/sign-in/email', { body: { email, password } }),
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
      expect(lines.map((line) => line.route)).toEqual(Array(7).fill('/auth/*'));
    });

    it('answers a database failure with a 500 that carries no detail', async () => {
      const empty = await createTestDatabase();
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
