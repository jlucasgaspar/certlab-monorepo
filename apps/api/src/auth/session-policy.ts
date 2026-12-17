import { createAuthMiddleware } from 'better-auth/api';

// Session rules that the Better Auth 1.7.30 endpoints do not enforce on their own
// (docs/auth-contract.md, "Session lifecycle"). Runs as a `hooks.before` middleware, after the
// origin check of the library and before the endpoint.

/** The entry routes that create a session, where the library accepts `rememberMe`. */
const sessionEntryPaths = new Set(['/sign-up/email', '/sign-in/email']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const sessionPolicy = createAuthMiddleware(async (ctx) => {
  // D4 on both entry routes: `rememberMe: false` would give a 1-day session that never refreshes.
  // Every session lasts 7 days and refreshes once a day of use, so the option is set back to `true`.
  if (sessionEntryPaths.has(ctx.path)) {
    const body: unknown = ctx.body;
    if (isRecord(body) && body.rememberMe === false) {
      return { context: { body: { ...body, rememberMe: true } } };
    }
    return;
  }
  // The sign-out endpoint logs a failed delete and still answers success, clearing the cookie. The
  // session row is deleted here first: a failure throws, so the request answers 500 with an empty
  // body, keeps the cookie and can be repeated. The endpoint then finds no row and clears the cookie.
  if (ctx.path === '/sign-out') {
    const token = await ctx.getSignedCookie(
      ctx.context.authCookies.sessionToken.name,
      ctx.context.secret,
    );
    if (token) await ctx.context.internalAdapter.deleteSession(token);
  }
  return;
});
