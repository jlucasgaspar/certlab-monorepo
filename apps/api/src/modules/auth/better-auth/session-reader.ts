import type { SessionReader } from '../http/require-session';
import type { Auth } from './auth';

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
