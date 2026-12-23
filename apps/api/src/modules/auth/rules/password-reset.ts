import type { GenericEndpointContext } from '@better-auth/core';
import { BASE_ERROR_CODES } from '@better-auth/core/error';
import { APIError } from 'better-auth/api';

import { renderResetPasswordEmail } from '../../../infrastructure/email/reset-password';
import type { EmailTransport } from '../../../infrastructure/email/transport';
import { negotiateLanguage } from '../../../infrastructure/http/language';

// Password reset (docs/auth-contract.md, "Password reset", decision D5). Better Auth 1.7.30 issues
// a token for any user it finds and, on reset, creates a `credential` account when there is none,
// which would add a password to an OAuth-only account. Both steps are limited here to accounts
// that already have a password.

export const resetPasswordPath = '/reset-password';

export const requestPasswordResetPath = '/request-password-reset';

/** The reset page of the Web UI, on the first trusted origin (phase 1.6). */
export const resetPagePath = '/reset-password';

const resetIdentifierPrefix = 'reset-password:';

/**
 * Whether the user has a `credential` account, read through the adapter of the current flow (the
 * library resolves it), never a separate client.
 */
async function hasPassword(ctx: GenericEndpointContext, userId: string): Promise<boolean> {
  return (await ctx.context.internalAdapter.findCredentialAccount(userId)) !== null;
}

/**
 * `databaseHooks.verification.create.before`. Vetoes (returns `false` for) a reset token whose user
 * has no `credential` account; the library then answers the same generic body and sends no email.
 */
export async function vetoResetWithoutPassword(
  verification: { identifier: string; value: string },
  context: GenericEndpointContext | null,
): Promise<boolean | undefined> {
  if (!verification.identifier.startsWith(resetIdentifierPrefix)) return undefined;
  if (context === null) throw new Error('The reset token is created outside an endpoint.');
  return (await hasPassword(context, verification.value)) ? undefined : false;
}

/**
 * The check of `POST /reset-password`, run by the `hooks.before` middleware before the endpoint:
 * a token whose user has no `credential` account answers `INVALID_TOKEN`, so the library never
 * creates one. An unknown, expired or used token is left to the endpoint, which rejects it too.
 * The token is selected as the endpoint selects it: the body one, or the query one when the body
 * one is missing or empty.
 */
export async function checkPasswordReset(
  ctx: GenericEndpointContext,
  body: Record<string, unknown>,
  query: Record<string, unknown>,
) {
  const token = typeof body.token === 'string' && body.token !== '' ? body.token : query.token;
  if (typeof token !== 'string' || token === '') return;
  const verification = await ctx.context.internalAdapter.findVerificationValue(
    `${resetIdentifierPrefix}${token}`,
  );
  if (verification !== null && !(await hasPassword(ctx, verification.value))) {
    throw APIError.from('BAD_REQUEST', BASE_ERROR_CODES.INVALID_TOKEN);
  }
}

/**
 * `emailAndPassword.sendResetPassword`: emails the link in the language of the `Accept-Language`
 * of the request (`pt-BR` for Portuguese, `en` otherwise). The link and the token are never logged.
 * A failed send propagates to the library, which logs only the error type and still answers the
 * generic body.
 */
export function resetPasswordSender(email: EmailTransport, fontBase: string) {
  return async ({ user, url }: { user: { email: string }; url: string }, request?: Request) => {
    const language = negotiateLanguage(request?.headers.get('Accept-Language'));
    const message = renderResetPasswordEmail({ language, url, fontBase });
    await email.send({ to: user.email, ...message });
  };
}
