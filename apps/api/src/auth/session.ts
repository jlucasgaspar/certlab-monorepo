import { isAPIError } from 'better-auth/api';
import type { MiddlewareHandler } from 'hono';

import { errorResponse } from '../http/errors';
import type { RequestLoggingVariables } from '../http/request-logging';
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
    try {
      const read = await auth.api.getSession({ headers, returnHeaders: true });
      return { userId: read.response?.user.id, headers: read.headers };
    } catch (error) {
      // A session revoked between its read and its refresh (D4) throws 401: it is none, too.
      if (isAPIError(error) && error.statusCode === 401) {
        return { userId: undefined, headers: new Headers() };
      }
      throw error;
    }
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
