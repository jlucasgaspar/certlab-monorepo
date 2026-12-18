import { errorEnvelopeSchema } from '@certlab/contracts/errors';
import { meResponseSchema } from '@certlab/contracts/me';
import { createRoute, OpenAPIHono } from '@hono/zod-openapi';

import type { AppEnv } from '../app';
import { authCors, type AuthMount } from '../auth/routes';
import { requireSession } from '../auth/session';
import { withValidationHooks } from '../http/validation';

/** The OpenAPI security scheme of the session cookie. */
export const sessionSecurityScheme = 'sessionCookie';

export const meRoute = createRoute({
  method: 'get',
  path: '/v1/me',
  tags: ['Account'],
  summary: 'Authenticated user',
  description:
    'Returns the user id of the session cookie. Without a valid session (missing, invalid, expired or revoked), the handler does not run.',
  security: [{ [sessionSecurityScheme]: [] }],
  responses: {
    200: {
      description: 'The session is valid.',
      content: { 'application/json': { schema: meResponseSchema } },
    },
    401: {
      description:
        'No valid session. `unauthorized` envelope; `message` follows `Accept-Language` (`en` or `pt-BR`).',
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
  },
});

/** `GET /v1/me` and the CORS of `/v1/*`, mounted at `/` with `AUTH_ENABLED=true` only. */
export function createMeRoutes(mount: AuthMount) {
  const routes = withValidationHooks(new OpenAPIHono<AppEnv>());
  routes.openAPIRegistry.registerComponent('securitySchemes', sessionSecurityScheme, {
    type: 'apiKey',
    in: 'cookie',
    name: mount.sessionCookieName,
    description: 'The signed, HttpOnly session cookie that sign-up and sign-in set.',
  });
  routes.use('/v1/*', authCors(mount.trustedOrigins));
  routes.use(meRoute.path, requireSession(mount.readSession));
  return routes.openapi(meRoute, (c) => {
    const userId = c.get('userId');
    // The session check above always sets it; without it, the route answers 500, never a body.
    if (userId === undefined) throw new Error('GET /v1/me ran without the session check');
    return c.json({ userId }, 200);
  });
}
