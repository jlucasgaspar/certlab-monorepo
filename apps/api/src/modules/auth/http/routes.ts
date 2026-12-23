import { isValidIP } from '@better-auth/core/utils/ip';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';
import { cors } from 'hono/cors';

import type { AppEnv } from '../../../app';
import { errorResponse } from '../../../infrastructure/http/errors';
import { withValidationHooks } from '../../../infrastructure/http/validation';
import { inviteHeader } from '../rules/admission';
import { sendVerificationEmailPath } from '../rules/email-verification';
import type { SessionReader } from './require-session';

// The mount of Better Auth under `/auth/*` (docs/auth-contract.md, "Route matrix"). It is an
// explicit allowlist: only the methods and paths below reach the Better Auth handler. Any other
// method or path under `/auth/*` answers the application 404 without invoking it, so a library
// upgrade that adds endpoints opens none.

export const authBasePath = '/auth';

/** The Better Auth rows of the route matrix that are enabled, as method and path under `/auth`. */
export const authRouteMatrix = [
  { method: 'POST', path: '/sign-up/email' },
  { method: 'POST', path: '/sign-in/email' },
  { method: 'GET', path: '/get-session' },
  { method: 'POST', path: '/sign-out' },
  { method: 'POST', path: '/delete-user' },
  { method: 'POST', path: '/sign-in/social' },
  { method: 'GET', path: '/callback/:providerId' },
  { method: 'POST', path: '/request-password-reset' },
  { method: 'GET', path: '/reset-password/:token' },
  { method: 'POST', path: '/reset-password' },
  { method: 'GET', path: '/verify-email' },
  { method: 'POST', path: '/send-verification-email' },
] as const;

/**
 * The library paths of Better Auth 1.7.30 that no row enables, as a second layer behind the
 * allowlist: the handler answers 404 for them even if a request reached it. Better Auth compares
 * this list with the concrete request path, so the paths with a parameter (`/callback/:id`,
 * `/reset-password/:token`) rely on the allowlist alone. A ticket that enables a path removes it
 * here and adds its row above, with its rate-limit rule and tests.
 */
export const disabledLibraryPaths = [
  '/verify-password',
  '/change-email',
  '/change-password',
  '/update-session',
  '/update-user',
  '/delete-user/callback',
  '/list-sessions',
  '/revoke-session',
  '/revoke-sessions',
  '/revoke-other-sessions',
  '/link-social',
  '/list-accounts',
  '/unlink-account',
  '/refresh-token',
  '/get-access-token',
  '/account-info',
  '/ok',
  '/error',
] as const;

/** Whether a concrete path matches a matrix path, where a `:name` segment matches one segment. */
export function matchesPath(pattern: string, path: string): boolean {
  const expected = pattern.split('/');
  const actual = path.split('/');
  return (
    expected.length === actual.length &&
    expected.every((segment, index) => segment.startsWith(':') || segment === actual[index])
  );
}

export function isAllowedAuthRoute(method: string, path: string): boolean {
  if (!path.startsWith(`${authBasePath}/`)) return false;
  const libraryPath = path.slice(authBasePath.length);
  return authRouteMatrix.some((row) => row.method === method && matchesPath(row.path, libraryPath));
}

/**
 * The CORS of `/auth/*` and `/v1/*` (docs/auth-contract.md, "CORS"): the trusted origins only, with
 * credentials.
 */
export function authCors(trustedOrigins: readonly string[]): MiddlewareHandler {
  return cors({
    origin: (origin) => (trustedOrigins.includes(origin) ? origin : null),
    credentials: true,
    allowMethods: ['GET', 'POST', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Accept-Language', inviteHeader],
    exposeHeaders: ['X-Request-ID', 'Retry-After', 'Content-Language'],
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Removes the session token from a successful JSON body (docs/auth-contract.md, "Session token
 * only in the cookie"):
 * `token` of sign-up and sign-in, and `session.token` of get-session. The session lives only in
 * the signed HttpOnly cookie. The status and every header but `Content-Length`, the cookies
 * included, stay as Better Auth set them; other bodies and errors pass through unchanged.
 */
export async function withoutSessionToken(response: Response): Promise<Response> {
  if (!response.ok || !(response.headers.get('Content-Type') ?? '').includes('application/json')) {
    return response;
  }
  let body: unknown;
  try {
    body = await response.clone().json();
  } catch {
    return response;
  }
  if (!isRecord(body)) return response;
  const rest = { ...body };
  delete rest.token;
  if (isRecord(rest.session)) {
    const session = { ...rest.session };
    delete session.token;
    rest.session = session;
  }
  const headers = new Headers(response.headers);
  headers.delete('Content-Length');
  return new Response(JSON.stringify(rest), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * The origin rule of docs/auth-contract.md ("Origins"), applied before the handler on every
 * mutation: an `Origin` must be one of the trusted origins, and a request with a cookie must carry
 * one. Better Auth 1.7.30 also trusts its own `baseURL` and falls back to `Referer` when `Origin` is
 * missing; this check does not. It answers with the codes of the library, whose own checks stay on.
 */
export function rejectedOrigin(request: Request, trustedOrigins: readonly string[]) {
  if (request.method !== 'POST') return undefined;
  const origin = request.headers.get('Origin');
  if (origin === null || origin === '' || origin === 'null') {
    return request.headers.has('Cookie')
      ? { code: 'MISSING_OR_NULL_ORIGIN', message: 'Missing or null Origin' }
      : undefined;
  }
  return trustedOrigins.includes(origin)
    ? undefined
    : { code: 'INVALID_ORIGIN', message: 'Invalid origin' };
}

/** The only request header Better Auth reads the client IP from (docs/auth-contract.md, "Key source"). */
export const clientIpHeader = 'x-certlab-client-ip';

/**
 * Why a request has no trusted client IP, or `undefined` when it has one. The value must be a
 * single IPv4 or IPv6 address, the only form Better Auth reads from the header.
 */
export function untrustedClientIp(value: string | undefined): 'missing' | 'invalid' | undefined {
  const ip = value?.trim() ?? '';
  if (ip === '') return 'missing';
  return isValidIP(ip) ? undefined : 'invalid';
}

export interface AuthMount {
  trustedOrigins: readonly string[];
  /** The Better Auth handler, `auth.handler`. */
  handler: (request: Request) => Promise<Response>;
  /** Reads the session of a request, for the session check of application routes. */
  readSession: SessionReader;
  /** The name of the session cookie, for the OpenAPI security scheme. */
  sessionCookieName: string;
}

/**
 * The CORS middleware and the allowlisted Better Auth routes, to mount at `/`. The routes are one
 * `/auth/*` pattern per method, so the request log records `/auth/*`, never the path, which can hold
 * a token. A path outside the matrix answers the application 404 from here; a method outside it
 * matches no route and gets the not-found handler of the app.
 *
 * Rate limits (docs/auth-contract.md, "Rate limits"): a request without a trusted client IP answers
 * 500 before the handler, so Better Auth never counts it in a shared bucket, and the Better Auth
 * 429 becomes the `rate_limited` envelope with `Retry-After`.
 */
/**
 * The resend answers the same for any address (docs/auth-contract.md, "Email verification"), but
 * Better Auth 1.7.30 answers `400 EMAIL_MISMATCH` or `EMAIL_ALREADY_VERIFIED` to a request with a
 * valid session cookie. The resend therefore reaches the handler without the `Cookie` header, after
 * the origin check has run on the received request, cookie included; the limits per IP do not read
 * it.
 */
function withoutSessionOnResend(request: Request) {
  if (new URL(request.url).pathname !== `${authBasePath}${sendVerificationEmailPath}`) {
    return request;
  }
  const headers = new Headers(request.headers);
  headers.delete('Cookie');
  return new Request(request, { headers });
}

export function createAuthRoutes(mount: AuthMount) {
  const pattern = `${authBasePath}/*`;
  const routes = withValidationHooks(new OpenAPIHono<AppEnv>());
  routes.use(pattern, authCors(mount.trustedOrigins));
  routes.on(['GET', 'POST'], pattern, async (c) => {
    if (!isAllowedAuthRoute(c.req.method, c.req.path)) return errorResponse(c, 404, 'not_found');
    const ipProblem = untrustedClientIp(c.req.header(clientIpHeader));
    if (ipProblem !== undefined) {
      // The reason only, never the value of the header.
      c.get('logger').error({ reason: ipProblem }, 'auth request without a trusted client IP');
      return errorResponse(c, 500, 'internal_error');
    }
    const rejection = rejectedOrigin(c.req.raw, mount.trustedOrigins);
    if (rejection !== undefined) return c.json(rejection, 403);
    const response = await mount.handler(withoutSessionOnResend(c.req.raw));
    if (response.status === 429) {
      const retryAfter = response.headers.get('X-Retry-After');
      if (retryAfter !== null) c.header('Retry-After', retryAfter);
      return errorResponse(c, 429, 'rate_limited');
    }
    return withoutSessionToken(response);
  });
  return routes;
}
