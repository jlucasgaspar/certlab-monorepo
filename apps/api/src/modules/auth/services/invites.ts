import { randomBytes } from 'node:crypto';

import { z } from 'zod';

import { insertInvite, type Queryable } from '../persistence/invite-repository';
import { hashInviteToken } from '../rules/admission';

// Issuing a stage invite (docs/auth-contract.md, "Admission in stage"). The token is 32 random bytes,
// shown once to the maintainer; the database keeps only its SHA-256 hash, the lower-cased email and a
// 7-day expiry. The runtime role cannot create invites (LAB-52), so the maintainer command writes
// them with a maintainer credential.

export const inviteLifetimeMs = 7 * 24 * 60 * 60 * 1000;

/** The email is not a valid address. The message holds no part of it. */
export class InvalidInviteEmailError extends Error {
  override name = 'InvalidInviteEmailError';

  constructor() {
    super('The email is not a valid address.');
  }
}

export interface IssuedInvite {
  /** The token to hand to the tester. Never stored, logged or written to a file. */
  token: string;
  expiresAt: Date;
}

/** The address as Better Auth stores it: trimmed and lower-cased. */
export function normalizeInviteEmail(value: string): string {
  const email = value.trim().toLowerCase();
  if (!z.email().safeParse(email).success) throw new InvalidInviteEmailError();
  return email;
}

export async function issueInvite(
  database: Queryable,
  email: string,
  now = new Date(),
): Promise<IssuedInvite> {
  const normalized = normalizeInviteEmail(email);
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(now.getTime() + inviteLifetimeMs);
  await insertInvite(database, {
    email: normalized,
    tokenHash: hashInviteToken(token),
    expiresAt,
    createdAt: now,
  });
  return { token, expiresAt };
}
