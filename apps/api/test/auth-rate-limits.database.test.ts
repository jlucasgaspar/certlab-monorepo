import { errorEnvelopeSchema } from '@certlab/contracts/errors';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { authRateLimit } from '../src/modules/auth/better-auth/rate-limit';
import { authRateLimitPolicy, defaultAuthRateLimit } from '../src/modules/auth/rules/rate-limits';
import { clientIpHeader } from '../src/modules/auth/http/routes';
import * as authSchema from '../src/modules/auth/persistence/schema';
import { runtimeDatabaseOn } from '../src/infrastructure/db/runtime-database';
import {
  call,
  createAuthApp,
  migrateTestDatabase,
  testSecret,
  testSettings,
  trustedOrigin,
} from './helpers/auth-harness';
import { captureLogs } from './helpers/log-capture';
import { createTestDatabase, runDatabaseTests, type TestDatabase } from './helpers/test-database';

// The D8 limits of /auth/* (docs/auth-contract.md, "Rate limits") on a disposable PostgreSQL 18, with
// the counter in the shared `rate_limit` table. Only `Date` is faked, so windows are deterministic.

let database: TestDatabase;
const start = new Date('2026-12-01T12:00:00.000Z').getTime();

async function rows() {
  const { rows: found } = await database.pool.query<{ key: string; count: number }>(
    'SELECT key, count FROM rate_limit ORDER BY key',
  );
  return found;
}

/** A sign-in that fails on the password: the limiter counts it like any accepted request. */
function signIn(app: ReturnType<typeof createAuthApp>['app'], ip: string, language = 'en') {
  return call(app, 'POST', '/auth/sign-in/email', {
    ip,
    body: { email: 'nobody@example.test', password: 'wrong-password-123' },
    headers: { 'Accept-Language': language },
  });
}

/** Waits until a statement on `rate_limit` waits for a row lock. Only `Date` is faked. */
async function waitForLockWait() {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const { rows: waiting } = await database.pool.query(
      `SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%rate_limit%'`,
    );
    if (waiting.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Expected a statement waiting for the rate_limit row.');
}

describe.skipIf(!runDatabaseTests)('the auth rate limits', () => {
  let app: ReturnType<typeof createAuthApp>['app'];

  beforeAll(async () => {
    database = await createTestDatabase();
    await migrateTestDatabase(database);
  });

  afterAll(async () => {
    await database.drop();
  });

  beforeEach(async () => {
    await database.pool.query('DELETE FROM rate_limit');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);
    ({ app } = createAuthApp(database, { logger: captureLogs().logger }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('lets requests under the limit through and refuses the next one with the envelope', async () => {
    for (let n = 0; n < 5; n += 1) {
      expect((await signIn(app, '192.0.2.1')).status).toBe(401);
    }
    vi.setSystemTime(start + 20_500);

    for (const [language, message] of [
      ['en', 'Too many requests. Try again later.'],
      ['pt-BR', 'Muitas requisições. Tente novamente mais tarde.'],
    ] as const) {
      const refused = await signIn(app, '192.0.2.1', language);
      expect(refused.status).toBe(429);
      expect(errorEnvelopeSchema.parse(await refused.json())).toEqual({
        error: { code: 'rate_limited', message },
      });
      // 39.5 s are left in the window of 60 s, rounded up.
      expect(refused.headers.get('Retry-After')).toBe('40');
      expect(refused.headers.get('Content-Language')).toBe(language);
      expect(refused.headers.get('X-Request-Id')).toMatch(/^[0-9a-f-]{36}$/);
    }
    expect(await rows()).toEqual([{ key: '192.0.2.1|/sign-in/email', count: 5 }]);
  });

  it('counts the window from the last accepted request; a refusal does not extend it', async () => {
    for (let n = 0; n < 4; n += 1) await signIn(app, '192.0.2.2');
    vi.setSystemTime(start + 30_000);
    await signIn(app, '192.0.2.2');

    vi.setSystemTime(start + 89_999);
    expect((await signIn(app, '192.0.2.2')).status).toBe(429);
    vi.setSystemTime(start + 90_000);

    expect((await signIn(app, '192.0.2.2')).status).toBe(401);
    expect(await rows()).toEqual([{ key: '192.0.2.2|/sign-in/email', count: 1 }]);
  });

  it.each([
    ['/sign-in/email', 60, 0, '60'],
    ['/sign-up/email', 600, 0, '600'],
    // Retry-After counts from the end of the read, and is at least 1 s.
    ['/sign-in/email', 60, 20_000, '40'],
    ['/sign-in/email', 60, 61_000, '1'],
  ] as const)(
    'computes Retry-After on %s from an acceptance that a concurrent request committed (%i s, +%i ms)',
    async (path, window, waited, retryAfter) => {
      const ip = '192.0.2.9';
      const key = `${ip}|${path}`;
      // Each call is counted before the endpoint answers (a wrong password, a missing invite).
      const send = () =>
        call(app, 'POST', `/auth${path}`, {
          ip,
          body: { name: 'Tester', email: 'nobody@example.test', password: 'wrong-password-123' },
        });
      for (let n = 0; n < 4; n += 1) expect((await send()).status).not.toBe(429);
      const lastAccepted = start + (window - 10) * 1000;
      vi.setSystemTime(lastAccepted);
      // The fifth call takes the last slot: its conditional update holds the row until it commits.
      // Its own connection: the sixth call and the lock check use both connections of the pool.
      const server = new URL(process.env.CERTLAB_TEST_DATABASE_URL ?? '');
      server.pathname = `/${database.name}`;
      const fifth = new pg.Client({ connectionString: server.toString() });
      await fifth.connect();
      try {
        await fifth.query('BEGIN');
        await fifth.query(
          'UPDATE rate_limit SET count = count + 1, last_request = $1 WHERE key = $2',
          [lastAccepted, key],
        );
        const sixth = send();
        await waitForLockWait();
        vi.setSystemTime(lastAccepted + waited);
        await fifth.query('COMMIT');

        const refused = await sixth;
        expect(refused.status).toBe(429);
        // The window from the fifth call, not the 10 s left from the fourth.
        expect(refused.headers.get('Retry-After')).toBe(retryAfter);
      } finally {
        await fifth.end();
      }
      const { rows: counter } = await database.pool.query<{ count: number; last_request: string }>(
        'SELECT count, last_request FROM rate_limit WHERE key = $1',
        [key],
      );
      expect(counter).toEqual([{ count: 5, last_request: String(lastAccepted) }]);
    },
  );

  it('keeps a later last_request that another instance stored first', async () => {
    const key = '192.0.2.10|/sign-in/email';
    await database.pool.query(
      `INSERT INTO rate_limit (id, key, count, last_request) VALUES ('later', $1, 3, $2)`,
      [key, start + 1000],
    );

    expect((await signIn(app, '192.0.2.10')).status).toBe(401);

    const { rows: counter } = await database.pool.query<{ count: number; last_request: string }>(
      'SELECT count, last_request FROM rate_limit WHERE key = $1',
      [key],
    );
    expect(counter).toEqual([{ count: 4, last_request: String(start + 1000) }]);
  });

  it('isolates the counters by trusted IP and by route pattern', async () => {
    for (let n = 0; n < 5; n += 1) await signIn(app, '192.0.2.3');
    expect((await signIn(app, '192.0.2.3')).status).toBe(429);

    expect((await signIn(app, '192.0.2.4')).status).toBe(401);
    const session = await call(app, 'GET', '/auth/get-session', { ip: '192.0.2.3', origin: '' });
    expect(session.status).toBe(200);
  });

  it('groups IPv6 addresses by /64, the library default', async () => {
    for (let n = 0; n < 5; n += 1) await signIn(app, `2001:db8:1:2::${String(n + 1)}`);

    expect((await signIn(app, '2001:db8:1:2:ffff::1')).status).toBe(429);
    expect((await signIn(app, '2001:db8:1:3::1')).status).toBe(401);
  });

  it('shares the counter between two instances, as two Lambda environments do', async () => {
    const { app: other } = createAuthApp(database, { logger: captureLogs().logger });
    for (let n = 0; n < 3; n += 1) await signIn(app, '192.0.2.5');
    for (let n = 0; n < 2; n += 1) await signIn(other, '192.0.2.5');

    expect((await signIn(other, '192.0.2.5')).status).toBe(429);
    expect((await signIn(app, '192.0.2.5')).status).toBe(429);
  });

  it('answers 500 without the handler and stores no row for a missing or invalid IP', async () => {
    for (const ip of [null, 'not-an-ip']) {
      const response = await call(app, 'POST', '/auth/sign-in/email', {
        ip,
        body: { email: 'nobody@example.test', password: 'wrong-password-123' },
      });
      expect(response.status).toBe(500);
      expect(errorEnvelopeSchema.parse(await response.json()).error.code).toBe('internal_error');
    }
    expect(await rows()).toEqual([]);
  });

  it('answers 500 internal_error and logs only the error type when the counter fails', async () => {
    const logs = captureLogs();
    const { app: broken } = createAuthApp(database, { logger: logs.logger });
    // A real read failure: the counter table is away during the request.
    await database.pool.query('ALTER TABLE rate_limit RENAME TO rate_limit_away');

    try {
      const response = await signIn(broken, '192.0.2.6', 'pt-BR');

      expect(response.status).toBe(500);
      expect(errorEnvelopeSchema.parse(await response.json())).toEqual({
        error: { code: 'internal_error', message: 'Ocorreu um erro inesperado.' },
      });
      expect(logs.lines().at(-1)).toMatchObject({ status: 500, errorType: 'DatabaseError' });
      expect(logs.raw()).not.toMatch(/rate_limit|relation/);
      expect(logs.raw()).not.toContain('192.0.2.6');
    } finally {
      await database.pool.query('ALTER TABLE rate_limit_away RENAME TO rate_limit');
    }
  });
});

/**
 * Better Auth with the same limiter and no allowlist or disabled paths, so every D8 rule is
 * exercised through the library's own path matching, the routes that are not exposed yet included.
 * Bodies are empty: the endpoint rejects them, but the limiter has already counted the request.
 */
function limiterOnly() {
  return betterAuth({
    baseURL: testSettings.baseURL,
    basePath: '/auth',
    secret: testSecret,
    trustedOrigins: [trustedOrigin],
    database: drizzleAdapter(runtimeDatabaseOn(database.pool).db, {
      provider: 'pg',
      schema: authSchema,
    }),
    emailAndPassword: { enabled: true },
    socialProviders: { github: { clientId: 'test-client', clientSecret: 'test-secret' } },
    advanced: { ipAddress: { ipAddressHeaders: [clientIpHeader] } },
    rateLimit: authRateLimit(database),
    telemetry: { enabled: false },
    logger: { disabled: true },
  });
}

describe.skipIf(!runDatabaseTests)('every D8 limit', () => {
  beforeAll(async () => {
    database = await createTestDatabase();
    await migrateTestDatabase(database);
  });

  afterAll(async () => {
    await database.drop();
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const concrete: Record<string, [method: string, path: string]> = {
    '/sign-in/email': ['POST', '/sign-in/email'],
    '/sign-up/email': ['POST', '/sign-up/email'],
    '/get-session': ['GET', '/get-session'],
    '/sign-out': ['POST', '/sign-out'],
    '/request-password-reset': ['POST', '/request-password-reset'],
    '/reset-password': ['POST', '/reset-password'],
    '/reset-password/:token': ['GET', '/reset-password/sentinel-reset-token'],
    '/delete-user': ['POST', '/delete-user'],
    '/sign-in/social': ['POST', '/sign-in/social'],
    '/callback/:providerId': ['GET', '/callback/github'],
    '/verify-email': ['GET', '/verify-email?token=sentinel-verification-token'],
    '/send-verification-email': ['POST', '/send-verification-email'],
  };

  it.each(authRateLimitPolicy.map((entry) => [entry.path, entry.rule ?? defaultAuthRateLimit]))(
    'limits %s to %o per IP',
    async (pattern, rule) => {
      const auth = limiterOnly();
      const [method, path] = concrete[pattern] ?? ['', ''];
      const ip = `198.51.100.${String(authRateLimitPolicy.findIndex((e) => e.path === pattern))}`;
      const send = () =>
        auth.handler(
          new Request(`${testSettings.baseURL}/auth${path}`, {
            method,
            headers: { Origin: trustedOrigin, [clientIpHeader]: ip },
          }),
        );

      for (let n = 0; n < rule.max; n += 1) expect((await send()).status).not.toBe(429);
      const refused = await send();
      expect(refused.status).toBe(429);
      expect(refused.headers.get('X-Retry-After')).toBe(String(rule.window));

      vi.setSystemTime(start + rule.window * 1000);
      expect((await send()).status).not.toBe(429);
      const { rows: stored } = await database.pool.query<{ key: string }>(
        'SELECT key FROM rate_limit WHERE key LIKE $1',
        [`${ip}|%`],
      );
      expect(stored).toEqual([{ key: `${ip}|${pattern}` }]);
    },
  );

  it('never stores the token of a path', async () => {
    const { rows: stored } = await database.pool.query<{ key: string }>(
      'SELECT key FROM rate_limit',
    );
    expect(stored.length).toBeGreaterThan(0);
    expect(JSON.stringify(stored)).not.toContain('sentinel-reset-token');
    expect(JSON.stringify(stored)).not.toContain('/github');
  });
});
