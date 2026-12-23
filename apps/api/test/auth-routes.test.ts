import { errorEnvelopeSchema } from '@certlab/contracts/errors';
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import { createAuth } from '../src/modules/auth/better-auth/auth';
import { authRateLimit } from '../src/modules/auth/better-auth/rate-limit';
import {
  authRateLimitPolicy,
  defaultAuthRateLimit,
  pathFreeKey,
  UnknownRateLimitRouteError,
} from '../src/modules/auth/rules/rate-limits';
import {
  authRouteMatrix,
  clientIpHeader,
  disabledLibraryPaths,
  matchesPath,
  withoutSessionToken,
} from '../src/modules/auth/http/routes';
import { runtimeDatabaseOn } from '../src/infrastructure/db/runtime-database';
import { createMemoryTransport } from '../src/infrastructure/email/transport';
import {
  setsCacheCookie,
  stubSession,
  testSecret,
  testSettings,
  testSocialCredentials,
  trustedOrigin,
  untrustedOrigin,
} from './helpers/auth-harness';
import { captureLogs } from './helpers/log-capture';

// The mount of /auth/* (docs/auth-contract.md, "Route matrix" and "CORS"), with a stand-in for the
// Better Auth handler, so no database is needed.

function appWithHandler() {
  const handler = vi.fn(() => Promise.resolve(new Response('{"from":"handler"}', { status: 200 })));
  const app = createApp({
    auth: { trustedOrigins: testSettings.trustedOrigins, handler, ...stubSession() },
  });
  return { app, handler };
}

/** The trusted client IP that the entry points set (docs/auth-contract.md, "Key source"). */
const withIp = { [clientIpHeader]: '192.0.2.10' };

const preflight = (origin: string) => ({
  method: 'OPTIONS',
  headers: {
    Origin: origin,
    'Access-Control-Request-Method': 'POST',
    'Access-Control-Request-Headers': 'content-type,x-certlab-invite',
  },
});

describe('the /auth/* allowlist', () => {
  it.each(authRouteMatrix.map((row) => [row.method, `/auth${row.path}`]))(
    'passes %s %s to the handler',
    async (method, path) => {
      const { app, handler } = appWithHandler();

      const response = await app.request(path, { method, headers: withIp });

      expect(response.status).toBe(200);
      expect(handler).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ['POST', '/auth/change-email'],
    ['GET', '/auth/sign-in/social'],
    ['GET', '/auth/request-password-reset'],
    ['GET', '/auth/reset-password'],
    ['POST', '/auth/reset-password/some-token'],
    ['GET', '/auth/reset-password/some-token/extra'],
    ['POST', '/auth/callback/google'],
    ['GET', '/auth/callback/google/extra'],
    ['GET', '/auth/callback'],
    ['GET', '/auth/ok'],
    ['GET', '/auth/sign-in/email'],
    ['POST', '/auth/get-session'],
    ['PUT', '/auth/sign-out'],
    ['DELETE', '/auth/sign-out'],
    ['POST', '/auth/sign-up/email/extra'],
    ['GET', '/auth'],
  ])('answers the application 404 for %s %s without the handler', async (method, path) => {
    const { app, handler } = appWithHandler();

    const response = await app.request(path, {
      method,
      headers: { 'Accept-Language': 'pt-BR' },
    });

    expect(response.status).toBe(404);
    expect(errorEnvelopeSchema.parse(await response.json())).toEqual({
      error: { code: 'not_found', message: 'O recurso solicitado não foi encontrado.' },
    });
    expect(response.headers.get('Content-Language')).toBe('pt-BR');
    expect(handler).not.toHaveBeenCalled();
  });

  it('logs the route pattern, never the path', async () => {
    const logs = captureLogs();
    const handler = () => Promise.resolve(new Response(null, { status: 204 }));
    const app = createApp({
      logger: logs.logger,
      auth: { trustedOrigins: testSettings.trustedOrigins, handler, ...stubSession() },
    });

    await app.request('/auth/reset-password/sentinel-token-path', { headers: withIp });
    await app.request('/auth/get-session', { headers: withIp });

    expect(logs.raw()).not.toContain('sentinel-token-path');
    expect(logs.lines().map((line) => line.route)).toEqual(['/auth/*', '/auth/*']);
  });

  it('keeps the library 404 for every unused path, as a second layer', async () => {
    // Building Better Auth opens no connection; no request below reaches the database.
    const pool = new pg.Pool({ host: '127.0.0.1', port: 1 });
    const auth = createAuth({
      settings: testSettings,
      secret: testSecret,
      database: runtimeDatabaseOn(pool),
      logger: captureLogs().logger,
      socialCredentials: testSocialCredentials,
      email: createMemoryTransport(),
    });
    const enabled = new Set<string>(authRouteMatrix.map((row) => row.path));
    const libraryPaths = Object.values(auth.api)
      .map((endpoint) => (endpoint as { path?: string }).path)
      .filter((path): path is string => path !== undefined && !enabled.has(path));
    const concrete = libraryPaths.filter((path) => !path.includes(':'));

    // A library upgrade that adds a path fails here until the path is listed or enabled.
    expect([...disabledLibraryPaths].sort()).toEqual([...concrete].sort());
    for (const path of disabledLibraryPaths) {
      const response = await auth.handler(
        new Request(`${testSettings.baseURL}/auth${path}`, {
          method: 'POST',
          headers: { Origin: trustedOrigin },
        }),
      );
      expect(response.status).toBe(404);
    }
    await pool.end();
  });
});

describe('the CORS of /auth/*', () => {
  it('answers a preflight from a trusted origin with credentials', async () => {
    const { app, handler } = appWithHandler();

    const response = await app.request('/auth/sign-in/email', preflight(trustedOrigin));

    expect(response.status).toBe(204);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(trustedOrigin);
    expect(response.headers.get('Access-Control-Allow-Credentials')).toBe('true');
    expect(response.headers.get('Access-Control-Allow-Methods')).toBe('GET,POST,OPTIONS');
    expect(response.headers.get('Access-Control-Allow-Headers')).toBe(
      'Content-Type,Accept-Language,X-Certlab-Invite',
    );
    expect(response.headers.get('Access-Control-Expose-Headers')).toBe(
      'X-Request-ID,Retry-After,Content-Language',
    );
    expect(handler).not.toHaveBeenCalled();
  });

  it('gives an untrusted origin no Access-Control-Allow-Origin', async () => {
    const { app } = appWithHandler();

    const preflightResponse = await app.request('/auth/sign-in/email', preflight(untrustedOrigin));
    const request = await app.request('/auth/get-session', {
      headers: { Origin: untrustedOrigin },
    });

    expect(preflightResponse.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(request.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('leaves /health without CORS', async () => {
    const { app } = appWithHandler();

    const response = await app.request('/health', { headers: { Origin: trustedOrigin } });

    expect(response.status).toBe(200);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });
});

describe('with AUTH_ENABLED=false', () => {
  const app = createApp();

  it.each([
    ['POST', '/auth/sign-in/email'],
    ['GET', '/auth/get-session'],
  ])('answers the application 404 for %s %s', async (method, path) => {
    const response = await app.request(path, { method, headers: { Origin: trustedOrigin } });

    expect(response.status).toBe(404);
    expect(errorEnvelopeSchema.parse(await response.json()).error.code).toBe('not_found');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('answers a preflight with the 404 and no CORS headers', async () => {
    const response = await app.request('/auth/sign-in/email', preflight(trustedOrigin));

    expect(response.status).toBe(404);
    expect(errorEnvelopeSchema.parse(await response.json()).error.code).toBe('not_found');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(response.headers.get('Access-Control-Allow-Methods')).toBeNull();
  });

  it('keeps GET /health', async () => {
    expect((await app.request('/health')).status).toBe(200);
  });
});

describe('the session token of the bodies', () => {
  const json = (body: unknown, status = 200) => {
    const headers = new Headers({
      'Content-Type': 'application/json',
      'Content-Length': '999',
      'X-Kept': 'yes',
    });
    headers.append('Set-Cookie', 'a=1; Path=/; HttpOnly');
    headers.append('Set-Cookie', 'b=2; Path=/; HttpOnly');
    return new Response(JSON.stringify(body), { status, headers });
  };

  it.each([
    ['sign-up', { token: 'secret-token', user: { id: 'u1' } }, { user: { id: 'u1' } }],
    [
      'sign-in',
      { redirect: false, token: 'secret-token', user: { id: 'u1' } },
      { redirect: false, user: { id: 'u1' } },
    ],
    [
      'get-session',
      { session: { id: 's1', token: 'secret-token', expiresAt: 'x' }, user: { id: 'u1' } },
      { session: { id: 's1', expiresAt: 'x' }, user: { id: 'u1' } },
    ],
  ])('removes it from the %s body and keeps status and headers', async (_route, body, expected) => {
    const response = await withoutSessionToken(json(body));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(expected);
    expect(response.headers.get('Content-Type')).toBe('application/json');
    expect(response.headers.get('X-Kept')).toBe('yes');
    expect(response.headers.get('Content-Length')).toBeNull();
    expect(response.headers.getSetCookie()).toEqual([
      'a=1; Path=/; HttpOnly',
      'b=2; Path=/; HttpOnly',
    ]);
  });

  it.each([
    ['an error', json({ code: 'INVALID_EMAIL_OR_PASSWORD', token: 'kept' }, 401)],
    ['a null session', json(null)],
    ['a body without JSON', new Response('ok', { status: 200 })],
    [
      'an unreadable JSON body',
      new Response('', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    ],
  ])('passes %s through unchanged', async (_case, original) => {
    expect(await withoutSessionToken(original)).toBe(original);
  });
});

describe('the check for the session cache cookie', () => {
  const headers = (...cookies: string[]) => {
    const result = new Headers();
    for (const cookie of cookies) result.append('Set-Cookie', cookie);
    return result;
  };

  it.each([
    ['whole', '__Secure-certlab-test.session_data=eyJhbGciOi; Path=/; HttpOnly'],
    ['in parts', '__Secure-certlab-test.session_data.0=any-value; Path=/; HttpOnly'],
    ['without a prefix', 'session_data.1=; Path=/'],
  ])('finds a cache cookie %s, whatever its value', (_case, cookie) => {
    expect(
      setsCacheCookie(headers('__Secure-certlab-test.session_token=abc.def; Path=/', cookie)),
    ).toBe(true);
  });

  it('finds none in the session cookie alone', () => {
    expect(
      setsCacheCookie(headers('__Secure-certlab-test.session_token=session_data; Path=/')),
    ).toBe(false);
  });
});

describe('the origin rule before the handler', () => {
  it.each([
    ['a POST with a cookie and no Origin', 'POST', { Cookie: 'a=1' }, 403],
    ['a POST from an untrusted Origin', 'POST', { Origin: untrustedOrigin }, 403],
    [
      'a POST from the trusted Origin with a cookie',
      'POST',
      { Origin: trustedOrigin, Cookie: 'a=1' },
      200,
    ],
    ['a POST without a cookie or an Origin', 'POST', {}, 200],
    ['a GET with a cookie and no Origin', 'GET', { Cookie: 'a=1' }, 200],
  ])('answers %s', async (_case, method, headers, status) => {
    const { app, handler } = appWithHandler();
    const path = method === 'GET' ? '/auth/get-session' : '/auth/sign-out';

    const response = await app.request(path, { method, headers: { ...withIp, ...headers } });

    expect(response.status).toBe(status);
    expect(handler).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
  });
});

describe('the trusted client IP before the handler', () => {
  it.each([
    ['no header', {}, 'missing'],
    ['an empty header', { [clientIpHeader]: ' ' }, 'missing'],
    ['a value that is not an IP', { [clientIpHeader]: 'sentinel-not-an-ip' }, 'invalid'],
    ['a list of IPs', { [clientIpHeader]: '192.0.2.1, 192.0.2.2' }, 'invalid'],
  ])('answers 500 internal_error for %s, without the handler', async (_case, headers, reason) => {
    const logs = captureLogs();
    const handler = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    const app = createApp({
      logger: logs.logger,
      auth: { trustedOrigins: testSettings.trustedOrigins, handler, ...stubSession() },
    });

    const response = await app.request('/auth/sign-in/email', {
      method: 'POST',
      headers: { Origin: trustedOrigin, 'Accept-Language': 'pt-BR', ...headers },
    });

    expect(response.status).toBe(500);
    expect(errorEnvelopeSchema.parse(await response.json())).toEqual({
      error: { code: 'internal_error', message: 'Ocorreu um erro inesperado.' },
    });
    expect(response.headers.get('X-Request-Id')).toMatch(/^[0-9a-f-]{36}$/);
    expect(handler).not.toHaveBeenCalled();
    expect(logs.lines()).toEqual([
      expect.objectContaining({ level: 'error', reason }),
      expect.objectContaining({ route: '/auth/*', status: 500 }),
    ]);
    expect(logs.raw()).not.toContain('sentinel-not-an-ip');
    expect(logs.raw()).not.toContain('192.0.2.');
  });

  it.each(['192.0.2.1', '2001:db8::1', '::ffff:192.0.2.1'])('passes %s', async (ip) => {
    const { app, handler } = appWithHandler();

    const response = await app.request('/auth/get-session', { headers: { [clientIpHeader]: ip } });

    expect(response.status).toBe(200);
    expect(handler).toHaveBeenCalledOnce();
  });
});

describe('the Better Auth 429', () => {
  const limited = () =>
    Promise.resolve(
      new Response('{"message":"Too many requests. Please try again later."}', {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'X-Retry-After': '40' },
      }),
    );

  it.each([
    ['en', 'Too many requests. Try again later.'],
    ['pt-BR', 'Muitas requisições. Tente novamente mais tarde.'],
    ['fr', 'Too many requests. Try again later.'],
  ])('becomes rate_limited with Retry-After, in %s', async (language, message) => {
    const app = createApp({
      auth: { trustedOrigins: testSettings.trustedOrigins, handler: limited, ...stubSession() },
    });

    const response = await app.request('/auth/sign-in/email', {
      method: 'POST',
      headers: { ...withIp, Origin: trustedOrigin, 'Accept-Language': language },
    });

    expect(response.status).toBe(429);
    expect(errorEnvelopeSchema.parse(await response.json())).toEqual({
      error: { code: 'rate_limited', message },
    });
    expect(response.headers.get('Retry-After')).toBe('40');
    expect(response.headers.get('X-Retry-After')).toBeNull();
    expect(response.headers.get('X-Request-Id')).toMatch(/^[0-9a-f-]{36}$/);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(trustedOrigin);
  });

  it('answers 500 internal_error when the handler throws, as a counter failure does', async () => {
    const logs = captureLogs();
    const handler = () => Promise.reject(new TypeError('sentinel storage failure'));
    const app = createApp({
      logger: logs.logger,
      auth: { trustedOrigins: testSettings.trustedOrigins, handler, ...stubSession() },
    });

    const response = await app.request('/auth/get-session', { headers: withIp });

    expect(response.status).toBe(500);
    expect(errorEnvelopeSchema.parse(await response.json()).error.code).toBe('internal_error');
    expect(logs.lines()).toEqual([
      expect.objectContaining({ status: 500, errorType: 'TypeError' }),
    ]);
    expect(logs.raw()).not.toContain('sentinel storage failure');
  });
});

describe('the rate-limit policy', () => {
  it('has an entry for every row of the route matrix, so no route is exposed without one', () => {
    for (const row of authRouteMatrix) {
      expect(authRateLimitPolicy.some((entry) => entry.path === row.path)).toBe(true);
    }
  });

  it('sets the D8 limits and the default', () => {
    const options = authRateLimit({ pool: new pg.Pool() });

    expect(options.enabled).toBe(true);
    expect({ window: options.window, max: options.max }).toEqual(defaultAuthRateLimit);
    expect(defaultAuthRateLimit).toEqual({ window: 10, max: 100 });
    expect(options.customRules).toEqual({
      '/sign-in/email': { window: 60, max: 5 },
      '/sign-up/email': { window: 600, max: 5 },
      '/request-password-reset': { window: 900, max: 3 },
      '/reset-password': { window: 900, max: 5 },
      '/delete-user': { window: 600, max: 3 },
      '/sign-in/social': { window: 60, max: 10 },
      '/callback/*': { window: 60, max: 10 },
      '/send-verification-email': { window: 900, max: 3 },
    });
  });

  it.each([
    ['192.0.2.1|/sign-in/email', '192.0.2.1|/sign-in/email'],
    ['192.0.2.1|/reset-password/sentinel-token', '192.0.2.1|/reset-password/:token'],
    [
      '2001:0db8:0000:0000:0000:0000:0000:0000|/callback/github',
      '2001:0db8:0000:0000:0000:0000:0000:0000|/callback/:providerId',
    ],
  ])('keys %s by its pattern', (key, expected) => {
    expect(pathFreeKey(key)).toBe(expected);
  });

  it.each(['192.0.2.1|/list-sessions', '192.0.2.1|/reset-password/a/b', 'no-separator'])(
    'fails closed for %s, a path without an entry',
    (key) => {
      expect(() => pathFreeKey(key)).toThrow(UnknownRateLimitRouteError);
    },
  );

  it('matches one segment per parameter', () => {
    expect(matchesPath('/callback/:providerId', '/callback/google')).toBe(true);
    expect(matchesPath('/callback/:providerId', '/callback')).toBe(false);
  });
});
