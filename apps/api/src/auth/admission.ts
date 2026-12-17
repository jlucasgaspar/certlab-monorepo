import { createHash } from 'node:crypto';

import type { BetterAuthPlugin, GenericEndpointContext } from '@better-auth/core';
import { getCurrentAdapter } from '@better-auth/core/context';
import { APIError } from 'better-auth/api';

// Admission in stage (docs/auth-contract.md, "Admission in stage"). An account is created only with
// a single-use invite that the maintainer issued for that email. The check and the consumption run
// in the database transaction that creates the user, through the adapter bound to it, so a later
// failure in that transaction rolls the consumption back and two sign-ups cannot use one invite.

/** Request header that carries the invite token on `POST /auth/sign-up/email`. */
export const inviteHeader = 'X-Certlab-Invite';

/** Stable Better Auth-class code of a refused admission. */
export const signUpNotAllowed = 'SIGN_UP_NOT_ALLOWED';

/** Lower-case hex SHA-256 of an invite token, the only form the database stores. */
export function hashInviteToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function refuse(): never {
  throw new APIError('FORBIDDEN', {
    code: signUpNotAllowed,
    message: 'Sign-up is not allowed.',
  });
}

/** The `stage_invite` table as a Better Auth model, so the adapter can read and write it. */
export const stageInviteModel = {
  id: 'certlab-stage-invite',
  schema: {
    stageInvite: {
      // The table is created by the versioned migrations (src/auth/schema.ts), never by Better Auth.
      disableMigration: true,
      fields: {
        email: { type: 'string', required: true },
        tokenHash: { type: 'string', required: true, unique: true },
        expiresAt: { type: 'date', required: true },
        consumedAt: { type: 'date', required: false },
        createdAt: { type: 'date', required: true },
      },
    },
  },
} satisfies BetterAuthPlugin;

/**
 * `databaseHooks.user.create.before`. Accepts the new user only when the invite header matches an
 * invite for the same email that is not expired and not consumed, and consumes it with one
 * conditional update (consumption time still empty, exactly one row). The update locks the row, so
 * a concurrent sign-up with the same invite waits, then matches no row and is refused. Any other
 * case throws a 403 `SIGN_UP_NOT_ALLOWED`, which rolls the transaction back.
 */
export async function admitUser(
  user: { email: string },
  context: GenericEndpointContext | null,
): Promise<void> {
  const token = context?.headers?.get(inviteHeader) ?? '';
  if (context === null || token === '') refuse();

  const adapter = await getCurrentAdapter(context.context.adapter);
  const now = new Date();
  const consumed = await adapter.updateMany({
    model: 'stageInvite',
    where: [
      { field: 'tokenHash', value: hashInviteToken(token) },
      { field: 'email', value: user.email },
      { field: 'consumedAt', value: null },
      { field: 'expiresAt', operator: 'gt', value: now },
    ],
    update: { consumedAt: now },
  });
  if (consumed !== 1) refuse();
}
