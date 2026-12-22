import type { GenericEndpointContext } from '@better-auth/core';
import { BASE_ERROR_CODES } from '@better-auth/core/error';
import { APIError } from 'better-auth/api';

import type { EmailTransport } from '../email/transport';
import { renderVerifyEmail } from '../email/verify-email';
import { negotiateLanguage } from '../http/language';

// Email verification of a password sign-up (docs/auth-contract.md, "Email verification", decision
// D3 as revised on 2026-12-22, LAB-74). Better Auth 1.7.30 signs a stateless token (a JWT that
// holds the email and the user id) valid for `expiresIn`, and accepts it again after the email is
// verified. The check below makes a link single use: once the email is verified, every link of
// that email is refused.

export const verifyEmailPath = '/verify-email';

export const sendVerificationEmailPath = '/send-verification-email';

/**
 * The page of the Web UI that a confirmation link returns to, on the first trusted origin: the
 * sign-in page, since a confirmation opens no session (with `error` when the link is refused).
 */
export const signInPagePath = '/sign-in';

/** Validity of a confirmation link, in seconds. */
export const verificationTokenExpiresIn = 60 * 60;

/**
 * The email in the payload of a verification token, read without checking the signature. It only
 * selects a refusal, never an acceptance: the endpoint verifies the token itself.
 */
function emailOfToken(token: string): string | undefined {
  const payload = token.split('.')[1];
  if (payload === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (typeof value !== 'object' || value === null) return undefined;
    const { email, updateTo } = value as { email?: unknown; updateTo?: unknown };
    // Change-email tokens are not issued: `/change-email` is not in the route matrix.
    if (updateTo !== undefined) return undefined;
    return typeof email === 'string' ? email : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The check of `GET /verify-email`, run by the `hooks.before` middleware before the endpoint, once
 * the return destination passed the origin rules: a token whose email is already verified answers
 * `INVALID_TOKEN`, as the library answers an invalid one (a redirect to `callbackURL` with
 * `error=INVALID_TOKEN`, or 401). An unknown, expired or forged token is left to the endpoint.
 */
export async function checkEmailVerification(
  ctx: GenericEndpointContext,
  query: Record<string, unknown>,
) {
  const { token, callbackURL } = query;
  if (typeof token !== 'string' || token === '') return;
  const email = emailOfToken(token);
  if (email === undefined) return;
  const found = await ctx.context.internalAdapter.findUserByEmail(email);
  if (found?.user.emailVerified !== true) return;
  if (typeof callbackURL === 'string' && callbackURL !== '') {
    const url = new URL(callbackURL, ctx.context.baseURL);
    url.searchParams.set('error', BASE_ERROR_CODES.INVALID_TOKEN.code);
    throw ctx.redirect(URL.canParse(callbackURL) ? url.href : `${url.pathname}${url.search}`);
  }
  throw APIError.from('UNAUTHORIZED', BASE_ERROR_CODES.INVALID_TOKEN);
}

/**
 * `emailVerification.sendVerificationEmail`: emails the link in the language of the
 * `Accept-Language` of the request (`pt-BR` for Portuguese, `en` otherwise). The link and the token
 * are never logged.
 */
export function verificationEmailSender(email: EmailTransport, fontBase: string) {
  return async ({ user, url }: { user: { email: string }; url: string }, request?: Request) => {
    const language = negotiateLanguage(request?.headers.get('Accept-Language'));
    const message = renderVerifyEmail({ language, url, fontBase });
    await email.send({ to: user.email, ...message });
  };
}
