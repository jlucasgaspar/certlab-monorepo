import { errorEnvelopeSchema } from '@certlab/contracts/errors';
import { meResponseSchema } from '@certlab/contracts/me';
import { createRoute, OpenAPIHono } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';

import type { AppEnv } from '../../app';
import { withValidationHooks } from '../../infrastructure/http/validation';
import { requireSession } from '../auth/http/require-session';
import type { AuthMount } from '../auth/http/routes';

/** The OpenAPI security scheme of the session cookie. */
export const sessionSecurityScheme = 'sessionCookie';

/** Hono also routes HEAD to a GET handler; only GET reaches the session check. */
const onlyGet: MiddlewareHandler<AppEnv> = async (c, next) =>
  c.req.method === 'GET' ? next() : c.notFound();

/** `GET /v1/me`, mounted at `/` with `AUTH_ENABLED=true` only. */
export function createMeRoutes(mount: AuthMount) {
  const routes = withValidationHooks(new OpenAPIHono<AppEnv>());
  routes.openAPIRegistry.registerComponent('securitySchemes', sessionSecurityScheme, {
    type: 'apiKey',
    in: 'cookie',
    name: mount.sessionCookieName,
    description: 'The signed, HttpOnly session cookie that sign-up and sign-in set.',
  });
  const route = createRoute({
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
    middleware: [onlyGet, requireSession(mount.readSession)] as const,
  });
  return routes.openapi(route, (c) => c.json({ userId: c.get('userId') }, 200));
}
