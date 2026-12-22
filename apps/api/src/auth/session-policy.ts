import { BASE_ERROR_CODES } from '@better-auth/core/error';
import { APIError, createAuthMiddleware, signOut } from 'better-auth/api';

import { checkAccountDeletion, deleteUserPath } from './deletion';
import {
  checkEmailVerification,
  sendVerificationEmailPath,
  verifyEmailPath,
  signInPagePath,
} from './email-verification';
import {
  checkPasswordReset,
  requestPasswordResetPath,
  resetPagePath,
  resetPasswordPath,
} from './password-reset';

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

const relativeBase = 'https://relative.invalid';

/**
 * The root-relative rules of Better Auth 1.7.30 (`isSafeRelativeURL`), applied to the encoded value
 * that the client gets: a path on the same origin, never `//host` or a backslash. The encoded value
 * holds no raw control character, so that rule of the library has nothing left to check.
 */
function isSafeRelativePath(value: string) {
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return false;
  const pathEnd = value.search(/[?#]/);
  const path = pathEnd === -1 ? value : value.slice(0, pathEnd);
  if (/%2[fF]|%5[cC]/.test(path)) return false;
  return new URL(value, relativeBase).origin === relativeBase;
}

/**
 * Better Auth 1.7.30 also accepts its own `baseURL` as an absolute destination. An absolute
 * destination must be on one of the trusted origins; a relative path is left to the library.
 * Returns the values with each absolute destination that holds characters a header cannot carry
 * (such as a Unicode path) in its percent-encoded form, so the library can write it to `Location`
 * after the session exists; a relative path is encoded the same way.
 */
function checkedDestinations(values: Record<string, unknown>, trustedOrigins: readonly string[]) {
  let checked = values;
  for (const [field, code] of destinations) {
    const value = values[field];
    if (typeof value !== 'string') continue;
    if (!URL.canParse(value)) {
      // A relative path, which the library validates. One that the header cannot carry is passed
      // on percent-encoded and still relative. Encoding resolves `..` segments, which can turn an
      // accepted path into `//host`, so the encoded value must pass the same rules again.
      if (value.startsWith('/') && /[^\x20-\x7e]/.test(value)) {
        const url = new URL(value, relativeBase);
        const encoded = `${url.pathname}${url.search}${url.hash}`;
        if (!isSafeRelativePath(encoded)) throw APIError.from('FORBIDDEN', code);
        checked = { ...checked, [field]: encoded };
      }
      continue;
    }
    const url = new URL(value);
    if (!trustedOrigins.includes(url.origin)) throw APIError.from('FORBIDDEN', code);
    if (/[^\x20-\x7e]/.test(value)) checked = { ...checked, [field]: url.href };
  }
  return checked;
}

/** A failed revocation, without the database error, which can hold values of the session. */
class SessionRevocationError extends Error {
  override name = 'SessionRevocationError';

  constructor() {
    super('The session could not be revoked.');
  }
}

export function createSessionPolicy(trustedOrigins: readonly string[]) {
  // The Web UI is the first trusted origin, as for the OAuth error page.
  const [webOrigin] = trustedOrigins;
  return createAuthMiddleware(async (ctx) => {
    const received: unknown = ctx.body;
    // Admission in stage: the OAuth state never keeps client data. `additionalData` is not used, and
    // an invite sent there would be stored with the state. It is deleted from the received body,
    // because Better Auth merges a body returned by a hook with the received one.
    // GitHub asks only for the scopes of the server (`user:email`): `scopes` from the client would
    // be added to them and widen the consent screen.
    if (ctx.path === '/sign-in/social' && isRecord(received)) {
      delete received.additionalData;
      if (received.provider === 'github') delete received.scopes;
    }
    const query: unknown = ctx.query;
    let body = received;
    // On mutations, as the check of the library.
    if (ctx.request?.method === 'POST') {
      if (isRecord(received)) body = checkedDestinations(received, trustedOrigins);
      if (isRecord(query)) checkedDestinations(query, trustedOrigins);
    }

    // D4 on both entry routes: `rememberMe: false` would give a 1-day session that never
    // refreshes. Every session lasts 7 days and refreshes once a day of use, so the option is set
    // back to `true`.
    if (sessionEntryPaths.has(ctx.path) && isRecord(body) && body.rememberMe === false) {
      body = { ...body, rememberMe: true };
    }
    // D5: a link without a destination would end on the API, never on the reset page, so a missing
    // or empty `redirectTo` becomes the reset page of the Web UI.
    if (
      ctx.path === requestPasswordResetPath &&
      webOrigin !== undefined &&
      isRecord(body) &&
      (body.redirectTo === undefined || body.redirectTo === '')
    ) {
      body = { ...body, redirectTo: `${webOrigin}${resetPagePath}` };
    }
    // Email verification: a link without a destination would end on the API, so a missing or empty
    // `callbackURL` of a sign-up or a resend becomes the sign-in page of the Web UI.
    if (
      (ctx.path === '/sign-up/email' || ctx.path === sendVerificationEmailPath) &&
      webOrigin !== undefined &&
      isRecord(body) &&
      (body.callbackURL === undefined || body.callbackURL === '')
    ) {
      body = { ...body, callbackURL: `${webOrigin}${signInPagePath}` };
    }
    // A confirmation link works once: the destination passes the origin rules, then only the open
    // that moves the account from pending to confirmed succeeds.
    // The confirmation uses the checked destination, and a relative one passes the rules of the
    // library here, before the account changes: the received value, since encoding a Unicode path
    // drops the host of `//host`.
    if (ctx.path === verifyEmailPath && isRecord(query)) {
      const { callbackURL } = query;
      if (
        typeof callbackURL === 'string' &&
        callbackURL !== '' &&
        !URL.canParse(callbackURL) &&
        !isSafeRelativePath(callbackURL)
      ) {
        throw APIError.from('FORBIDDEN', BASE_ERROR_CODES.INVALID_CALLBACK_URL);
      }
      const checked = checkedDestinations(query, trustedOrigins);
      const answer = await checkEmailVerification(ctx, checked);
      if (answer !== undefined) return answer;
    }
    // D6: confirmation and re-authentication before the endpoint deletes anything.
    if (ctx.path === deleteUserPath) await checkAccountDeletion(ctx, isRecord(body) ? body : {});
    // D5: a reset never creates a password on an account without one.
    if (ctx.path === resetPasswordPath) {
      await checkPasswordReset(ctx, isRecord(body) ? body : {}, isRecord(query) ? query : {});
    }
    // The sign-out endpoint logs a failed delete and still answers success, clearing the cookie.
    // The session row is deleted here first, once the body passes the schema of the endpoint (an
    // invalid one gets its 400 and keeps the session). A failure is logged through the library
    // logger, which keeps only the error type, and replaced by an error without its values: the
    // request answers 500 with an empty body, keeps the cookie and can be repeated. The endpoint
    // then finds no row and clears the cookie.
    if (ctx.path === '/sign-out' && signOut.options.body.safeParse(body).success) {
      const token = await ctx.getSignedCookie(
        ctx.context.authCookies.sessionToken.name,
        ctx.context.secret,
      );
      if (token) {
        try {
          await ctx.context.internalAdapter.deleteSession(token);
        } catch (error) {
          ctx.context.logger.error('session revocation failed', error);
          throw new SessionRevocationError();
        }
      }
    }
    return body === received ? undefined : { context: { body } };
  });
}
