import { createHash } from 'node:crypto';

import type { BetterAuthPlugin, GenericEndpointContext } from '@better-auth/core';
import { getCurrentAdapter } from '@better-auth/core/context';
import {
  addOAuthServerContext,
  APIError,
  createAuthMiddleware,
  getOAuthState,
} from 'better-auth/api';

// Admission in stage (docs/auth-contract.md, "Admission in stage"). An account is created only with
// a single-use invite that the maintainer issued for that email. The check and the consumption run
// in the database transaction that creates the user, through the adapter bound to it, so a later
// failure in that transaction rolls the consumption back and two sign-ups cannot use one invite.

/**
 * Request header that carries the invite token on `POST /auth/sign-up/email` and on the
 * `POST /auth/sign-in/social` that starts a first OAuth sign-in.
 */
export const inviteHeader = 'X-Certlab-Invite';

/** The path of the email sign-up, the only one that reads the invite from the header. */
const emailSignUpPath = '/sign-up/email';

/** The path that starts an OAuth sign-in, where the invite enters the OAuth state. */
const socialSignInPath = '/sign-in/social';

/** The key of the invite hash in the server-trusted part of the OAuth state. */
const inviteHashKey = 'certlabInviteHash';

/** Stable Better Auth-class code of a refused admission. */
export const signUpNotAllowed = 'SIGN_UP_NOT_ALLOWED';

/** Lower-case hex SHA-256 of an invite token, the only form the database stores. */
export function hashInviteToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** The hash of the invite header, or `undefined` without one. */
function inviteHashFromHeaders(headers: Headers | undefined): string | undefined {
  const token = headers?.get(inviteHeader) ?? '';
  return token === '' ? undefined : hashInviteToken(token);
}

function refuse(): never {
  throw new APIError('FORBIDDEN', {
    code: signUpNotAllowed,
    message: 'Sign-up is not allowed.',
  });
}

/**
 * The admission plugin: the `stage_invite` table as a Better Auth model, so the adapter can read and
 * write it, and the start of a first OAuth sign-in. On `POST /sign-in/social` it stores the hash of
 * the invite header with `addOAuthServerContext`, the part of the OAuth state that the client
 * cannot set, so it reaches the callback; the token never enters the state. Without a header nothing
 * is stored: signing in to an existing account needs no invite. Better Auth runs this plugin hook
 * after the `hooks.before` of the configuration, so a start that the session policy refuses stores
 * nothing.
 */
export const stageAdmission = {
  id: 'certlab-stage-invite',
  schema: {
    stageInvite: {
      // The table is created by the versioned migrations (../persistence/schema.ts), never by
      // Better Auth.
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
  hooks: {
    before: [
      {
        matcher: (ctx) => ctx.path === socialSignInPath,
        handler: createAuthMiddleware(async (ctx) => {
          const inviteHash = inviteHashFromHeaders(ctx.headers);
          if (inviteHash !== undefined)
            await addOAuthServerContext({ [inviteHashKey]: inviteHash });
        }),
      },
    ],
  },
} satisfies BetterAuthPlugin;

/**
 * The invite hash that admits the new user, or `undefined`:
 * - email sign-up: the hash of the invite header;
 * - OAuth callback: the hash in the server-trusted OAuth state, only when the provider reported the
 *   email as verified. The client-controlled `additionalData` of the state is never read.
 * Any other path that creates a user has no invite, so it is refused.
 */
async function inviteHashOf(
  user: { emailVerified?: boolean | null },
  context: GenericEndpointContext,
): Promise<string | undefined> {
  if (context.path === emailSignUpPath) return inviteHashFromHeaders(context.headers);
  if (!context.path.startsWith('/callback/') || user.emailVerified !== true) return undefined;
  const hash = (await getOAuthState())?.serverContext?.[inviteHashKey];
  return typeof hash === 'string' && hash !== '' ? hash : undefined;
}

/**
 * `databaseHooks.user.create.before` with `AUTH_REQUIRE_INVITE=false`: admits an email sign-up, and
 * an OAuth callback only when the provider reported the email as verified. Any other path that
 * creates a user is refused, as with invites.
 */
export function admitUserWithoutInvite(
  user: { emailVerified?: boolean | null },
  context: GenericEndpointContext | null,
): Promise<void> {
  if (context === null) refuse();
  if (context.path === emailSignUpPath) return Promise.resolve();
  if (context.path.startsWith('/callback/') && user.emailVerified === true)
    return Promise.resolve();
  refuse();
}

/**
 * `databaseHooks.user.create.before`, on both admission paths. Accepts the new user only when the
 * invite hash (see `inviteHashOf`) matches an invite for the same email that is not expired and not
 * consumed, and consumes it with one conditional update (consumption time still empty, exactly one
 * row). The update locks the row, so a concurrent sign-up with the same invite waits, then matches
 * no row and is refused. Any other case throws a 403 `SIGN_UP_NOT_ALLOWED`, which rolls the
 * transaction back; on the OAuth path the callback redirects to the error URL with that code.
 */
export async function admitUser(
  user: { email: string; emailVerified?: boolean | null },
  context: GenericEndpointContext | null,
): Promise<void> {
  if (context === null) refuse();
  const inviteHash = await inviteHashOf(user, context);
  if (inviteHash === undefined) refuse();

  const adapter = await getCurrentAdapter(context.context.adapter);
  const now = new Date();
  const consumed = await adapter.updateMany({
    model: 'stageInvite',
    where: [
      { field: 'tokenHash', value: inviteHash },
      { field: 'email', value: user.email },
      { field: 'consumedAt', value: null },
      { field: 'expiresAt', operator: 'gt', value: now },
    ],
    update: { consumedAt: now },
  });
  if (consumed !== 1) refuse();
}
