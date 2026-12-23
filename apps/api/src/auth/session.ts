import type { MiddlewareHandler } from 'hono';

import { errorResponse } from '../infrastructure/http/errors';
import type { RequestLoggingVariables } from '../infrastructure/http/request-logging';
import type { Auth } from './auth';

// The session check of the application routes (docs/auth-contract.md, "Session check"). It reads
// the Better Auth session of the cookie before the handler and hands the handler only the user id.

/** The session read from a request: the user id when the session is valid, and the cookie headers. */
export interface SessionRead {
  userId: string | undefined;
  /**
   * The `Set-Cookie` headers of the read: the refreshed cookie of a session in use (D4), or the
   * expired cookie of a session that is gone.
   */
  headers: Headers;
}

export type SessionReader = (headers: Headers) => Promise<SessionRead>;

/**
 * Reads the session with `auth.api.getSession`, as `GET /auth/get-session` does: the signed cookie
 * is checked with the current secret, and an unknown, expired or revoked session is none.
 */
export function sessionReader(auth: Auth): SessionReader {
  return async (headers) => {
    // As a response, the read keeps its `Set-Cookie` headers on a 401 too: a session revoked
    // between its read and its refresh (D4) is none, and its cookie is cleared.
    const response = await auth.api.getSession({ headers, asResponse: true });
    if (response.status === 401) return { userId: undefined, headers: response.headers };
    if (!response.ok) throw new Error(`The session read answered ${String(response.status)}.`);
    const session = (await response.json()) as Awaited<ReturnType<Auth['api']['getSession']>>;
    return { userId: session?.user.id, headers: response.headers };
  };
}

/**
 * Lets a request through only with a valid session. Without one, it answers 401 `unauthorized` and
 * the handler never runs. With one, it sets `userId` for the handler and the request log line.
 */
export function requireSession(
  read: SessionReader,
): MiddlewareHandler<{ Variables: RequestLoggingVariables & { userId: string } }> {
  return async (c, next) => {
    const { userId, headers } = await read(c.req.raw.headers);
    for (const cookie of headers.getSetCookie()) c.header('Set-Cookie', cookie, { append: true });
    if (userId === undefined) return errorResponse(c, 401, 'unauthorized');
    c.set('userId', userId);
    await next();
  };
}
