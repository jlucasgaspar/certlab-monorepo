import type { GenericEndpointContext } from '@better-auth/core';
import { getCurrentAdapter } from '@better-auth/core/context';
import { BASE_ERROR_CODES } from '@better-auth/core/error';
import { APIError, getSessionFromCtx } from 'better-auth/api';

// Account deletion (docs/auth-contract.md, "Account deletion", decision D6). Better Auth 1.7.30
// deletes the user, its accounts and its sessions in one transaction; these rules add the explicit
// confirmation, the re-authentication on the server and the cleanup of `verification` rows.

export const deleteUserPath = '/delete-user';

/** How recent the session of an OAuth-only account must be: a new provider sign-in. */
export const oauthReauthenticationWindowMs = 5 * 60 * 1000;

export const deleteConfirmationRequired = 'DELETE_CONFIRMATION_REQUIRED';
export const passwordRequired = 'PASSWORD_REQUIRED';
export const reauthenticationRequired = 'REAUTHENTICATION_REQUIRED';

function refuse(code: string, message: string): never {
  throw new APIError('BAD_REQUEST', { code, message });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The checks of `POST /delete-user`, run by the `hooks.before` middleware before the endpoint:
 * - a `token` field is refused: deletion never goes through an email;
 * - the body carries `confirm: true`;
 * - an account with a password sends a password, which the endpoint then verifies
 *   (`INVALID_PASSWORD` when wrong), even on a fresh session;
 * - an OAuth-only account has a session created in the last 5 minutes.
 * Without a session, the checks stop and the endpoint answers its own 401.
 */
export async function checkAccountDeletion(ctx: GenericEndpointContext, body: unknown) {
  const fields = isRecord(body) ? body : {};
  if (fields.token !== undefined) {
    throw APIError.from('BAD_REQUEST', BASE_ERROR_CODES.INVALID_TOKEN);
  }
  if (fields.confirm !== true) {
    refuse(deleteConfirmationRequired, 'Confirm the deletion with "confirm": true.');
  }
  const session = await getSessionFromCtx(ctx);
  if (session === null) return;

  const accounts = await ctx.context.internalAdapter.findAccounts(session.user.id);
  if (accounts.some((account) => account.providerId === 'credential')) {
    if (typeof fields.password !== 'string' || fields.password === '') {
      refuse(passwordRequired, 'The current password is required.');
    }
    return;
  }
  const age = Date.now() - new Date(session.session.createdAt).getTime();
  if (age >= oauthReauthenticationWindowMs) {
    refuse(reauthenticationRequired, 'Sign in again with the provider, then delete the account.');
  }
}

/**
 * `databaseHooks.user.delete.before`. Deletes the `verification` rows whose value is the user id
 * (such as a pending reset token) through the adapter of the deletion transaction, so a failure
 * here or later rolls everything back. It throws on any failure and never returns `false`, which
 * would skip the deletion without an error.
 */
export async function deleteUserVerifications(
  user: { id: string },
  context: GenericEndpointContext | null,
): Promise<void> {
  if (context === null) throw new Error('The user deletion runs outside an endpoint.');
  const adapter = await getCurrentAdapter(context.context.adapter);
  await adapter.deleteMany({ model: 'verification', where: [{ field: 'value', value: user.id }] });
}
