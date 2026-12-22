import type { GenericEndpointContext } from '@better-auth/core';
import { BASE_ERROR_CODES } from '@better-auth/core/error';
import { appendQueryParams } from '@better-auth/core/utils/url';
import { APIError } from 'better-auth/api';
import { verifyJWT } from 'better-auth/crypto';

import { EmailSendError, type EmailTransport } from '../email/transport';
import { renderVerifyEmail } from '../email/verify-email';
import { negotiateLanguage } from '../http/language';

// Email verification of a password sign-up (docs/auth-contract.md, "Email verification", decision
// D3 as revised on 2026-12-22, LAB-74).

export const verifyEmailPath = '/verify-email';

export const sendVerificationEmailPath = '/send-verification-email';

/**
 * The page of the Web UI that a confirmation link returns to, on the first trusted origin: the
 * sign-in page, since a confirmation opens no session (with `error` when the link is refused).
 */
export const signInPagePath = '/sign-in';

/** Validity of a confirmation link, in seconds. */
export const verificationTokenExpiresIn = 60 * 60;

/** The payload of a confirmation link that Better Auth 1.7.30 signs for a sign-up or a resend. */
interface VerificationPayload {
  email?: unknown;
  userId?: unknown;
  updateTo?: unknown;
}

/**
 * The check of `GET /verify-email`, run by the `hooks.before` middleware before the endpoint, once
 * the return destination passed the origin rules. Better Auth 1.7.30 signs a stateless token (a JWT
 * with the email and the user id) and accepts it again after the email is verified, even by two
 * opens at the same time. So this check confirms the email itself, in one conditional update that
 * only a pending account matches: the open that wins goes on to the endpoint, which finds the email
 * verified and answers as for a confirmation (a redirect to `callbackURL`, no session). Any other
 * open of a valid link answers `INVALID_TOKEN`, as the library answers an invalid one (a redirect to
 * `callbackURL` with `error=INVALID_TOKEN`, or 401). The signature and the expiry are checked first,
 * so a forged or expired token confirms nothing and is left to the endpoint to refuse, as is a link
 * of an unknown account. The library's `beforeEmailVerification` and `afterEmailVerification` are
 * not configured, so nothing skips them.
 */
export async function checkEmailVerification(
  ctx: GenericEndpointContext,
  query: Record<string, unknown>,
) {
  const { token, callbackURL } = query;
  if (typeof token !== 'string') return;
  const payload = await verifyJWT<VerificationPayload>(token, ctx.context.secret);
  if (payload === null || typeof payload.email !== 'string' || payload.updateTo !== undefined) {
    return;
  }
  const email = payload.email.toLowerCase();
  const where = [
    { field: 'email', value: email },
    { field: 'emailVerified', value: false },
  ];
  if (typeof payload.userId === 'string') where.push({ field: 'id', value: payload.userId });
  const confirmed = await ctx.context.adapter.updateMany({
    model: 'user',
    where,
    update: { emailVerified: true, updatedAt: new Date() },
  });
  if (confirmed > 0) return;
  const found = await ctx.context.internalAdapter.findUserByEmail(email);
  if (found?.user.emailVerified !== true) return;
  if (typeof callbackURL === 'string' && callbackURL !== '') {
    const params = new URLSearchParams({ error: BASE_ERROR_CODES.INVALID_TOKEN.code });
    throw ctx.redirect(appendQueryParams(callbackURL, params));
  }
  throw APIError.from('UNAUTHORIZED', BASE_ERROR_CODES.INVALID_TOKEN);
}

/**
 * `emailVerification.sendVerificationEmail`: emails the link in the language of the
 * `Accept-Language` of the request (`pt-BR` for Portuguese, `en` otherwise). The link and the token
 * are never logged. A failed send (`EmailSendError`) is logged with its type and not thrown, so the
 * sign-up and the resend keep their generic answer and the account stays pending; any other error
 * propagates.
 */
export function verificationEmailSender(
  email: EmailTransport,
  fontBase: string,
  log: { log: (level: 'error', message: string, error: Error) => void },
) {
  return async ({ user, url }: { user: { email: string }; url: string }, request?: Request) => {
    const language = negotiateLanguage(request?.headers.get('Accept-Language'));
    const message = renderVerifyEmail({ language, url, fontBase });
    try {
      await email.send({ to: user.email, ...message });
    } catch (error) {
      if (!(error instanceof EmailSendError)) throw error;
      log.log('error', 'Failed to send the verification email', error);
    }
  };
}
