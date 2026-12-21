import { errorEnvelopeSchema } from '@certlab/contracts/errors';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { issueInvite } from '../src/auth/invites';
import {
  call,
  createAuthApp,
  defined,
  migrateTestDatabase,
  sessionCookie,
  sessionCookieName,
} from './helpers/auth-harness';
import { captureLogs } from './helpers/log-capture';
import { createTestDatabase, runDatabaseTests, type TestDatabase } from './helpers/test-database';

// `POST /auth/delete-user` (docs/auth-contract.md, "Account deletion", decision D6) on fictitious
// accounts in a disposable PostgreSQL 18. Runs when CERTLAB_TEST_DATABASE_URL is set, and always
// in CI. A pending reset token and an OAuth-only account are fixture rows: their flows are other
// tickets.

const password = 'sentinel-password-61c2e4';

let database: TestDatabase;

describe.skipIf(!runDatabaseTests)('account deletion', () => {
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
  async function signUp(email: string, app = harness.app) {
    const { token } = await issueInvite(database.pool, email);
    const response = await call(app, 'POST', '/auth/sign-up/email', {
      body: { name: 'Tester', email, password },
      invite: token,
    });
    expect(response.status).toBe(200);
    const { rows } = await database.pool.query<{ id: string }>(
      'SELECT id FROM "user" WHERE email = $1',
      [email],
    );
    return {
      cookie: defined(sessionCookie(response), 'a session cookie'),
      userId: defined(rows[0]?.id, 'the user id'),
    };
  }

  /** A pending reset token of the user, as the reset flow would store it. */
  async function pendingReset(userId: string) {
    const identifier = `reset-password:fixture-${userId}`;
    await database.pool.query(
      `INSERT INTO verification (id, identifier, value, expires_at)
       VALUES ($1, $2, $3, now() + interval '1 hour')`,
      [`verification-${userId}`, identifier, userId],
    );
    return identifier;
  }

  /** The number of rows of the user in each auth table. */
  async function rowsOf(userId: string) {
    const counts: Record<string, number> = {};
    for (const [table, column] of [
      ['user', 'id'],
      ['account', 'user_id'],
      ['session', 'user_id'],
      ['verification', 'value'],
    ] as const) {
      const { rows } = await database.pool.query<{ n: string }>(
        `SELECT count(*) AS n FROM "${table}" WHERE ${column} = $1`,
        [userId],
      );
      counts[table] = Number(rows[0]?.n);
    }
    return counts;
  }

  const intact = { user: 1, account: 1, session: 1, verification: 1 };
  const gone = { user: 0, account: 0, session: 0, verification: 0 };

  function deleteAccount(cookie: string | undefined, body: unknown, app = harness.app) {
    return call(app, 'POST', '/auth/delete-user', {
      body,
      ...(cookie === undefined ? {} : { cookie }),
    });
  }

  async function hasSession(cookie: string) {
    const response = await call(harness.app, 'GET', '/auth/get-session', { cookie, origin: '' });
    return (await response.json()) !== null;
  }

  async function codeOf(response: Response) {
    return ((await response.json()) as { code?: string }).code;
  }

  it('deletes the auth records of a confirmed request with the password at once', async () => {
    const { cookie, userId } = await signUp('delete-ok@example.test');
    const second = await call(harness.app, 'POST', '/auth/sign-in/email', {
      body: { email: 'delete-ok@example.test', password },
    });
    const otherCookie = defined(sessionCookie(second), 'a second session cookie');
    const reset = await pendingReset(userId);

    const response = await deleteAccount(cookie, { confirm: true, password });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, message: 'User deleted' });
    expect(sessionCookie(response)).toBe(`${sessionCookieName}=`);
    expect(await rowsOf(userId)).toEqual(gone);
    // Every earlier session is invalid, and the pending reset token no longer exists.
    expect(await hasSession(cookie)).toBe(false);
    expect(await hasSession(otherCookie)).toBe(false);
    const { internalAdapter } = await harness.auth.$context;
    expect(await internalAdapter.findVerificationValue(reset)).toBeNull();
  });

  it('keeps the other accounts whole', async () => {
    const kept = await signUp('delete-kept@example.test');
    await pendingReset(kept.userId);
    const removed = await signUp('delete-removed@example.test');

    expect((await deleteAccount(removed.cookie, { confirm: true, password })).status).toBe(200);

    expect(await rowsOf(kept.userId)).toEqual(intact);
    expect(await hasSession(kept.cookie)).toBe(true);
  });

  it.each([
    ['no session', false, { confirm: true, password }, 401, 'UNAUTHORIZED'],
    ['no confirmation', true, { password }, 400, 'DELETE_CONFIRMATION_REQUIRED'],
    [
      'a confirmation other than true',
      true,
      { confirm: 'true', password },
      400,
      'DELETE_CONFIRMATION_REQUIRED',
    ],
    ['the token field', true, { confirm: true, password, token: 'any' }, 400, 'INVALID_TOKEN'],
    ['no password on a fresh session', true, { confirm: true }, 400, 'PASSWORD_REQUIRED'],
    ['an empty password', true, { confirm: true, password: '' }, 400, 'PASSWORD_REQUIRED'],
    ['a wrong password', true, { confirm: true, password: 'not-it-123' }, 400, 'INVALID_PASSWORD'],
  ] as const)(
    'refuses %s and keeps the account',
    async (_case, withSession, body, status, code) => {
      const email = `delete-refused-${String(Math.random()).slice(2)}@example.test`;
      const { cookie, userId } = await signUp(email);
      await pendingReset(userId);

      const response = await deleteAccount(withSession ? cookie : undefined, body);

      expect(response.status).toBe(status);
      expect(await codeOf(response)).toBe(code);
      expect(response.headers.get('X-Request-ID')).toMatch(/^[0-9a-f-]{36}$/);
      expect(await rowsOf(userId)).toEqual(intact);
      expect(await hasSession(cookie)).toBe(true);
    },
  );

  it('keeps the account when the session read of the check fails', async () => {
    const { cookie, userId } = await signUp('delete-read-failed@example.test');
    await pendingReset(userId);
    const { internalAdapter } = await harness.auth.$context;
    vi.spyOn(internalAdapter, 'findSession').mockResolvedValueOnce(null);
    const deleteUser = vi.spyOn(internalAdapter, 'deleteUser');

    const response = await deleteAccount(cookie, { confirm: true });

    expect(response.status).toBe(401);
    expect(await codeOf(response)).toBe('UNAUTHORIZED');
    expect(deleteUser).not.toHaveBeenCalled();
    expect(await rowsOf(userId)).toEqual(intact);
    expect(await hasSession(cookie)).toBe(true);
  });

  describe('an OAuth-only account', () => {
    /** Turns a new user into an OAuth-only one: its single account becomes a GitHub account. */
    async function oauthOnly(email: string) {
      const user = await signUp(email);
      const signIn = await call(harness.app, 'POST', '/auth/sign-in/email', {
        body: { email, password },
      });
      const fresh = defined(sessionCookie(signIn), 'the session of a new sign-in');
      await database.pool.query(
        `UPDATE account SET provider_id = 'github', account_id = $2, password = NULL
          WHERE user_id = $1`,
        [user.userId, `github-${user.userId}`],
      );
      // The first session was created 6 minutes ago; the second one stands for a new sign-in.
      await database.pool.query(
        `UPDATE session SET created_at = now() - interval '6 minutes'
          WHERE user_id = $1 AND token <> $2`,
        [user.userId, decodeURIComponent(fresh.split('=')[1] ?? '').split('.')[0]],
      );
      return { ...user, fresh };
    }

    it('refuses a session created more than 5 minutes ago', async () => {
      const { cookie, userId } = await oauthOnly('delete-oauth-old@example.test');

      const response = await deleteAccount(cookie, { confirm: true });

      expect(response.status).toBe(400);
      expect(await codeOf(response)).toBe('REAUTHENTICATION_REQUIRED');
      expect((await rowsOf(userId)).user).toBe(1);
    });

    it('deletes with the session of a new provider sign-in, within 5 minutes', async () => {
      const { fresh, userId } = await oauthOnly('delete-oauth-new@example.test');

      const response = await deleteAccount(fresh, { confirm: true });

      expect(response.status).toBe(200);
      expect(await rowsOf(userId)).toEqual(gone);
    });
  });

  describe('a failure in the deletion transaction', () => {
    async function withTrigger(sql: string, run: () => Promise<void>) {
      await database.pool.query(`
        CREATE FUNCTION test_fail_delete() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'injected failure'; END $$;
        ${sql}
      `);
      try {
        await run();
      } finally {
        await database.pool.query(`
          DROP TRIGGER IF EXISTS test_fail_delete ON verification;
          DROP TRIGGER IF EXISTS test_fail_delete ON "user";
          DROP FUNCTION test_fail_delete();
        `);
      }
    }

    it('rolls everything back when the verification cleanup fails; a retry works', async () => {
      const { cookie, userId } = await signUp('delete-rollback@example.test');
      await pendingReset(userId);

      await withTrigger(
        `CREATE TRIGGER test_fail_delete BEFORE DELETE ON verification
           FOR EACH ROW EXECUTE FUNCTION test_fail_delete();`,
        async () => {
          const response = await deleteAccount(cookie, { confirm: true, password });

          expect(response.status).toBeGreaterThanOrEqual(400);
          expect(sessionCookie(response)).toBeUndefined();
          expect(await rowsOf(userId)).toEqual(intact);
          expect(await hasSession(cookie)).toBe(true);
        },
      );

      const retried = await deleteAccount(cookie, { confirm: true, password });
      expect(retried.status).toBe(200);
      expect(await rowsOf(userId)).toEqual(gone);
    });

    /** Fails the user delete, after the verification cleanup ran in the same transaction. */
    async function failAfterCleanup(transaction?: false) {
      const app =
        transaction === undefined
          ? harness.app
          : createAuthApp(database, { logger: logs.logger, transaction }).app;
      const email = `delete-after-cleanup-${String(transaction)}@example.test`;
      const { cookie, userId } = await signUp(email, app);
      await pendingReset(userId);
      await withTrigger(
        `CREATE TRIGGER test_fail_delete BEFORE DELETE ON "user"
           FOR EACH ROW EXECUTE FUNCTION test_fail_delete();`,
        async () => {
          await deleteAccount(cookie, { confirm: true, password }, app);
        },
      );
      return rowsOf(userId);
    }

    it('restores the cleaned verification rows when a later delete fails', async () => {
      expect(await failAfterCleanup()).toEqual(intact);
    });

    it('is detected when the adapter runs without transactions', async () => {
      // Without a real transaction the cleanup commits on its own: the same check fails.
      expect((await failAfterCleanup(false)).verification).toBe(0);
    });
  });

  describe('application errors', () => {
    it('keeps the confirmation callback of the library unreachable', async () => {
      const response = await call(harness.app, 'GET', '/auth/delete-user/callback?token=any', {
        origin: '',
        headers: { 'Accept-Language': 'pt-BR' },
      });

      expect(response.status).toBe(404);
      expect(errorEnvelopeSchema.parse(await response.json()).error.code).toBe('not_found');
      expect(response.headers.get('Content-Language')).toBe('pt-BR');
      expect(response.headers.get('X-Request-ID')).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('answers the fourth request of 10 minutes with the rate_limited envelope', async () => {
      const ip = '192.0.2.61';
      const send = () => call(harness.app, 'POST', '/auth/delete-user', { ip, body: {} });
      for (let n = 0; n < 3; n += 1) expect((await send()).status).toBe(400);

      const limited = await send();

      expect(limited.status).toBe(429);
      expect(errorEnvelopeSchema.parse(await limited.json()).error.code).toBe('rate_limited');
      expect(limited.headers.get('Retry-After')).not.toBeNull();
      expect(limited.headers.get('X-Request-ID')).toMatch(/^[0-9a-f-]{36}$/);
    });
  });
});
