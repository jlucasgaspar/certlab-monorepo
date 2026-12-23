// Writes of the `stage_invite` table outside Better Auth: the maintainer command issues invites with
// its own credential (docs/auth-contract.md, "Admission in stage"). Admission reads and consumes them
// through the Better Auth adapter of the sign-up transaction (rules/admission.ts).

/** A query runner: a pg client or pool. */
export interface Queryable {
  query: (text: string, values: unknown[]) => Promise<unknown>;
}

export interface InviteRow {
  /** Already trimmed and lower-cased. */
  email: string;
  /** SHA-256 of the token; the token itself is never stored. */
  tokenHash: string;
  expiresAt: Date;
  createdAt: Date;
}

export async function insertInvite(database: Queryable, invite: InviteRow): Promise<void> {
  await database.query(
    'INSERT INTO stage_invite (email, token_hash, expires_at, created_at) VALUES ($1, $2, $3, $4)',
    [invite.email, invite.tokenHash, invite.expiresAt, invite.createdAt],
  );
}
