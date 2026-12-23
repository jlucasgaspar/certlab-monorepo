import { errorEnvelopeSchema } from '@certlab/contracts/errors';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { issueInvite } from '../src/modules/auth/services/invites';
import { createAuthMount } from '../src/modules/auth/runtime';
import { sessionReader } from '../src/modules/auth/better-auth/session-reader';
import { requireSession } from '../src/modules/auth/http/require-session';
import {
  call,
  createAuthApp,
  defined,
  migrateTestDatabase,
  rotatedSecret,
  sessionCookie,
  sessionCookieName,
  testSettings,
  signUpConfirmed,
} from './helpers/auth-harness';
import { captureLogs } from './helpers/log-capture';
import { createTestDatabase, runDatabaseTests, type TestDatabase } from './helpers/test-database';

// `GET /v1/me` on real, disposable Better Auth sessions in a PostgreSQL 18 database
// (docs/auth-contract.md, "Session check"). Runs when CERTLAB_TEST_DATABASE_URL is set, and always
// in CI. Every secret is a random test value; the tests record only statuses and bodies.

const password = 'sentinel-password-5d1e8b';
const day = 24 * 60 * 60 * 1000;

let database: TestDatabase;

/** The session token of a `name=value` session cookie: the value is `<token>.<signature>`. */
function tokenOf(cookie: string) {
  return defined(
    decodeURIComponent(cookie.slice(cookie.indexOf('=') + 1)).split('.')[0],
    'the session token',
  );
}

describe.skipIf(!runDatabaseTests)('GET /v1/me on real sessions', () => {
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

  /** Signs up a new invited user; returns the session cookie and the user id. */
  async function signUp(email: string) {
    const { token } = await issueInvite(database.pool, email);
    const cookie = await signUpConfirmed(
      harness,
      { name: 'Tester', email, password },
      { invite: token },
    );
    const { rows } = await database.pool.query<{ id: string }>(
      'SELECT id FROM "user" WHERE email = $1',
      [email],
    );
    return {
      cookie,
      userId: defined(rows[0]?.id, 'the user id'),
    };
  }

  /**
   * Checks that a handler behind the session check never runs for the cookie, then that
   * `GET /v1/me` answers the 401 envelope with no user id in the log. The handler check runs first:
   * Better Auth deletes an expired session row on the first read.
   */
  async function expectRejected(cookie: string | undefined, { app, auth } = harness) {
    const handler = vi.fn(() => new Response('ran'));
    const guarded = new Hono().get('/v1/guarded', requireSession(sessionReader(auth)), handler);
    const guardedResponse = await guarded.request(`${testSettings.baseURL}/v1/guarded`, {
      headers: cookie === undefined ? {} : { Cookie: cookie },
    });
    expect(guardedResponse.status).toBe(401);
    expect(handler).not.toHaveBeenCalled();

    const response = await call(app, 'GET', '/v1/me', {
      origin: '',
      ...(cookie === undefined ? {} : { cookie }),
    });
    expect(response.status).toBe(401);
    expect(errorEnvelopeSchema.parse(await response.json()).error.code).toBe('unauthorized');
    expect(logs.lines().at(-1)).not.toHaveProperty('userId');
  }

  it('returns the user id and logs it, never the email or the session token', async () => {
    const email = 'me-valid@example.test';
    const { cookie, userId } = await signUp(email);

    const response = await call(harness.app, 'GET', '/v1/me', { cookie, origin: '' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ userId });
    expect(logs.lines().at(-1)).toMatchObject({ route: '/v1/me', status: 200, userId });
    expect(logs.raw()).not.toContain(email);
    expect(logs.raw()).not.toContain(tokenOf(cookie));
  });

  it('names the session cookie of the OpenAPI scheme as Better Auth sets it', () => {
    expect(createAuthMount(harness.auth, testSettings).sessionCookieName).toBe(sessionCookieName);
  });

  it('refreshes the cookie of a session in use for more than a day (D4)', async () => {
    const { cookie, userId } = await signUp('me-refresh@example.test');
    await database.pool.query(
      `UPDATE session SET expires_at = now() + interval '5 days' WHERE user_id = $1`,
      [userId],
    );

    const response = await call(harness.app, 'GET', '/v1/me', { cookie, origin: '' });

    expect(response.status).toBe(200);
    expect(defined(sessionCookie(response), 'a refreshed cookie')).toBe(cookie);
    const { rows } = await database.pool.query<{ expires_at: Date }>(
      'SELECT expires_at FROM session WHERE user_id = $1',
      [userId],
    );
    expect(defined(rows[0], 'the session').expires_at.getTime()).toBeGreaterThan(
      Date.now() + 6 * day,
    );
  });

  it('rejects a session revoked during its refresh and clears its cookie', async () => {
    const { cookie, userId } = await signUp('me-refresh-revoked@example.test');
    await database.pool.query(
      `UPDATE session SET expires_at = now() + interval '5 days' WHERE user_id = $1`,
      [userId],
    );
    const { internalAdapter } = await harness.auth.$context;
    const updateSession = internalAdapter.updateSession.bind(internalAdapter);
    // Sign-out on another device lands between the read of the session and its refresh.
    vi.spyOn(internalAdapter, 'updateSession').mockImplementationOnce(async (...args) => {
      await database.pool.query('DELETE FROM session WHERE user_id = $1', [userId]);
      return updateSession(...args);
    });

    const response = await call(harness.app, 'GET', '/v1/me', { cookie, origin: '' });

    expect(response.status).toBe(401);
    expect(errorEnvelopeSchema.parse(await response.json()).error.code).toBe('unauthorized');
    expect(sessionCookie(response)).toBe(`${sessionCookieName}=`);
  });

  it('rejects a request without a session cookie', async () => {
    await expectRejected(undefined);
  });

  it('rejects a cookie with an invalid signature', async () => {
    const { cookie } = await signUp('me-invalid@example.test');
    await expectRejected(`${sessionCookieName}=${encodeURIComponent(`${tokenOf(cookie)}.forged`)}`);
  });

  it('rejects an expired session', async () => {
    const { cookie, userId } = await signUp('me-expired@example.test');
    await database.pool.query(
      `UPDATE session SET expires_at = now() - interval '1 minute' WHERE user_id = $1`,
      [userId],
    );

    await expectRejected(cookie);
  });

  it('rejects a session revoked by sign-out', async () => {
    const { cookie } = await signUp('me-revoked@example.test');
    expect((await call(harness.app, 'POST', '/auth/sign-out', { cookie })).status).toBe(200);

    await expectRejected(cookie);
  });

  it('rejects a cookie issued before the auth secret changed', async () => {
    const { cookie } = await signUp('me-rotation@example.test');
    expect((await call(harness.app, 'GET', '/v1/me', { cookie, origin: '' })).status).toBe(200);

    // A new execution environment reads the new secret; the session row is still there.
    const rotated = createAuthApp(database, { logger: logs.logger, secret: rotatedSecret });

    await expectRejected(cookie, rotated);
  });
});
