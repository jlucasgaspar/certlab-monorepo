import { errorEnvelopeSchema } from '@certlab/contracts/errors';
import { meResponseSchema } from '@certlab/contracts/me';
import { BASE_ERROR_CODES } from '@better-auth/core/error';
import { APIError } from 'better-auth/api';
import { HTTPException } from 'hono/http-exception';
import { describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app';
import type { Auth } from '../src/auth/auth';
import { requireSession, sessionReader } from '../src/auth/session';
import {
  sessionCookieName,
  stubSession,
  testSettings,
  trustedOrigin,
  untrustedOrigin,
} from './helpers/auth-harness';
import { captureLogs } from './helpers/log-capture';

// The session check and `GET /v1/me` (docs/auth-contract.md, "Session check"), with a stand-in
// session reader, so no database is needed. me.database.test.ts runs them on real sessions.

function appWithSession(userId?: string, setCookie?: string) {
  const logs = captureLogs();
  const session = stubSession(
    userId,
    new Headers(setCookie === undefined ? {} : { 'Set-Cookie': setCookie }),
  );
  const app = createApp({
    logger: logs.logger,
    docs: true,
    auth: {
      trustedOrigins: testSettings.trustedOrigins,
      handler: () => Promise.resolve(new Response(null, { status: 500 })),
      ...session,
    },
  });
  return { app, logs, readSession: session.readSession };
}

const preflight = (origin: string) => ({
  method: 'OPTIONS',
  headers: { Origin: origin, 'Access-Control-Request-Method': 'GET' },
});

describe('GET /v1/me', () => {
  it('returns the user id of a valid session and logs it', async () => {
    const { app, logs } = appWithSession('user-42');

    const response = await app.request('/v1/me', { headers: { Cookie: 'any' } });

    expect(response.status).toBe(200);
    expect(meResponseSchema.parse(await response.json())).toEqual({ userId: 'user-42' });
    expect(logs.lines().at(-1)).toMatchObject({ route: '/v1/me', status: 200, userId: 'user-42' });
  });

  it('passes the Set-Cookie headers of the session read on', async () => {
    const refreshed = `${sessionCookieName}=refreshed; Path=/; HttpOnly; Secure; SameSite=Lax`;
    const { app } = appWithSession('user-42', refreshed);

    const response = await app.request('/v1/me');

    expect(response.headers.getSetCookie()).toEqual([refreshed]);
  });

  it.each([
    ['en', 'en', 'Authentication is required.'],
    ['pt-BR', 'pt-BR', 'É preciso se autenticar.'],
    ['fr-FR', 'en', 'Authentication is required.'],
  ])('answers 401 without a session (Accept-Language %s)', async (accept, language, message) => {
    const { app, logs } = appWithSession();

    const response = await app.request('/v1/me', {
      headers: { 'Accept-Language': accept, 'X-Request-ID': 'me-check-1' },
    });

    expect(response.status).toBe(401);
    expect(errorEnvelopeSchema.parse(await response.json())).toEqual({
      error: { code: 'unauthorized', message },
    });
    expect(response.headers.get('Content-Language')).toBe(language);
    expect(response.headers.get('X-Request-ID')).toBe('me-check-1');
    const line = logs.lines().at(-1);
    expect(line).toMatchObject({ requestId: 'me-check-1', route: '/v1/me', status: 401 });
    expect(line).not.toHaveProperty('userId');
  });
});

describe('GET /v1/me with another method', () => {
  it.each(['POST', 'HEAD'])(
    'answers %s with the application 404 without reading the session',
    async (method) => {
      const { app, readSession } = appWithSession('user-42');

      const response = await app.request('/v1/me', { method });

      expect(response.status).toBe(404);
      expect(readSession).not.toHaveBeenCalled();
    },
  );
});

describe('the session reader', () => {
  const readerThrowing = (error: Error) =>
    sessionReader({ api: { getSession: () => Promise.reject(error) } } as unknown as Auth);

  it('reads a session revoked during its refresh as none', async () => {
    const read = readerThrowing(
      APIError.from('UNAUTHORIZED', BASE_ERROR_CODES.FAILED_TO_GET_SESSION),
    );

    await expect(read(new Headers())).resolves.toMatchObject({ userId: undefined });
  });

  it('lets any other failure through', async () => {
    const failure = new Error('database down');

    await expect(readerThrowing(failure)(new Headers())).rejects.toBe(failure);
  });
});

describe('the session check', () => {
  function protectedApp(userId?: string) {
    const { app, readSession } = appWithSession(userId);
    const handler = vi.fn(() => new Response('ran'));
    app.get('/v1/protected', requireSession(readSession), handler);
    app.get('/v1/forbidden', requireSession(readSession), () => {
      throw new HTTPException(403);
    });
    return { app, handler, readSession };
  }

  it('keeps the handler from running without a session', async () => {
    const { app, handler } = protectedApp();

    const response = await app.request('/v1/protected');

    expect(response.status).toBe(401);
    expect(handler).not.toHaveBeenCalled();
  });

  it('reads the session from the request headers', async () => {
    const { app, handler, readSession } = protectedApp('user-42');

    await app.request('/v1/protected', { headers: { Cookie: 'a=b' } });

    expect(handler).toHaveBeenCalledOnce();
    expect(readSession.mock.calls[0]?.[0].get('Cookie')).toBe('a=b');
  });

  it('leaves an explicit prohibition of the route at 403 forbidden', async () => {
    const { app } = protectedApp('user-42');

    const response = await app.request('/v1/forbidden');

    expect(response.status).toBe(403);
    expect(errorEnvelopeSchema.parse(await response.json()).error.code).toBe('forbidden');
  });
});

describe('the CORS of /v1/*', () => {
  it('answers a preflight from a trusted origin without reading the session', async () => {
    const { app, readSession } = appWithSession();

    const response = await app.request('/v1/me', preflight(trustedOrigin));

    expect(response.status).toBe(204);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(trustedOrigin);
    expect(response.headers.get('Access-Control-Allow-Credentials')).toBe('true');
    expect(response.headers.get('Access-Control-Allow-Methods')).toBe('GET,POST,OPTIONS');
    expect(readSession).not.toHaveBeenCalled();
  });

  it('gives an untrusted origin no Access-Control-Allow-Origin', async () => {
    const { app } = appWithSession('user-42');

    const preflightResponse = await app.request('/v1/me', preflight(untrustedOrigin));
    const request = await app.request('/v1/me', { headers: { Origin: untrustedOrigin } });

    expect(preflightResponse.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(request.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });
});

describe('GET /v1/me with AUTH_ENABLED=false', () => {
  const app = createApp({ docs: true });

  it('answers the application 404 to GET and to a preflight, without CORS', async () => {
    for (const init of [{ headers: { Origin: trustedOrigin } }, preflight(trustedOrigin)]) {
      const response = await app.request('/v1/me', init);

      expect(response.status).toBe(404);
      expect(errorEnvelopeSchema.parse(await response.json()).error.code).toBe('not_found');
      expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
    }
  });

  it('leaves the route out of the OpenAPI document', async () => {
    const document = (await (await app.request('/openapi.json')).json()) as {
      paths: Record<string, unknown>;
    };

    expect(document.paths).not.toHaveProperty('/v1/me');
  });
});

describe('the OpenAPI document of GET /v1/me', () => {
  it('records the session requirement and the 200 and 401 responses', async () => {
    const { app } = appWithSession();
    const response = await app.request('/openapi.json');
    const json = (content: string) => ({
      content: { 'application/json': { schema: { $ref: `#/components/schemas/${content}` } } },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      paths: {
        '/v1/me': {
          get: {
            security: [{ sessionCookie: [] }],
            responses: { 200: json('MeResponse'), 401: json('ErrorEnvelope') },
          },
        },
      },
      components: {
        securitySchemes: {
          sessionCookie: { type: 'apiKey', in: 'cookie', name: sessionCookieName },
        },
      },
    });
  });
});
