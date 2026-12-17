import { BASE_ERROR_CODES } from '@better-auth/core/error';
import { APIError, createAuthMiddleware, signOut } from 'better-auth/api';

// Session rules that the Better Auth 1.7.30 endpoints do not enforce on their own
// (docs/auth-contract.md, "Session lifecycle" and "Origins"). Runs as a `hooks.before` middleware,
// after the origin check of the library and before the endpoint, so before any session changes.

/** The entry routes that create a session, where the library accepts `rememberMe`. */
const sessionEntryPaths = new Set(['/sign-up/email', '/sign-in/email']);

/** The return destinations that the library validates, with the code of each refusal. */
const destinations = [
  ['callbackURL', BASE_ERROR_CODES.INVALID_CALLBACK_URL],
  ['redirectTo', BASE_ERROR_CODES.INVALID_REDIRECT_URL],
  ['errorCallbackURL', BASE_ERROR_CODES.INVALID_ERROR_CALLBACK_URL],
  ['newUserCallbackURL', BASE_ERROR_CODES.INVALID_NEW_USER_CALLBACK_URL],
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Better Auth 1.7.30 also accepts its own `baseURL` as an absolute destination. An absolute
 * destination must be on one of the trusted origins; a relative path is left to the library.
 */
function rejectUntrustedDestinations(
  values: Record<string, unknown>,
  trustedOrigins: readonly string[],
) {
  for (const [field, code] of destinations) {
    const value = values[field];
    if (typeof value !== 'string' || !URL.canParse(value)) continue;
    if (!trustedOrigins.includes(new URL(value).origin)) throw APIError.from('FORBIDDEN', code);
  }
}

export function createSessionPolicy(trustedOrigins: readonly string[]) {
  return createAuthMiddleware(async (ctx) => {
    const body: unknown = ctx.body;
    const query: unknown = ctx.query;
    // On mutations, as the check of the library.
    if (ctx.request?.method === 'POST') {
      if (isRecord(body)) rejectUntrustedDestinations(body, trustedOrigins);
      if (isRecord(query)) rejectUntrustedDestinations(query, trustedOrigins);
    }

    // D4 on both entry routes: `rememberMe: false` would give a 1-day session that never
    // refreshes. Every session lasts 7 days and refreshes once a day of use, so the option is set
    // back to `true`.
    if (sessionEntryPaths.has(ctx.path)) {
      if (isRecord(body) && body.rememberMe === false) {
        return { context: { body: { ...body, rememberMe: true } } };
      }
      return;
    }
    // The sign-out endpoint logs a failed delete and still answers success, clearing the cookie.
    // The session row is deleted here first, once the body passes the schema of the endpoint (an
    // invalid one gets its 400 and keeps the session): a failure throws, so the request answers 500
    // with an empty body, keeps the cookie and can be repeated. The endpoint then finds no row and
    // clears the cookie.
    if (ctx.path === '/sign-out') {
      if (!signOut.options.body.safeParse(body).success) return;
      const token = await ctx.getSignedCookie(
        ctx.context.authCookies.sessionToken.name,
        ctx.context.secret,
      );
      if (token) await ctx.context.internalAdapter.deleteSession(token);
    }
    return;
  });
}
