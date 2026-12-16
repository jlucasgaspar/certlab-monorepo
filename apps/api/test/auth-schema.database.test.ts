import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';

import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { stageInvite, user } from '../src/auth/schema';
import { createTestDatabase, testDatabaseUrl, type TestDatabase } from './helpers/test-database';

// Runs only when CERTLAB_TEST_DATABASE_URL names a local PostgreSQL 18 (the CI
// `Test` job provides one). See "Database" in apps/api/README.md.

const migrationsFolder = join(import.meta.dirname, '..', 'migrations');
const authTables = ['account', 'rate_limit', 'session', 'stage_invite', 'user', 'verification'];

interface ColumnRow {
  table_name: string;
  column_name: string;
  data_type: string;
  is_nullable: 'YES' | 'NO';
  column_default: string | null;
}

/** Column name -> "type, null|not null[, default <expr>]" for one table. */
function describeColumns(rows: ColumnRow[], table: string): Record<string, string> {
  return Object.fromEntries(
    rows
      .filter((row) => row.table_name === table)
      .map((row) => [
        row.column_name,
        [
          row.data_type,
          row.is_nullable === 'YES' ? 'null' : 'not null',
          ...(row.column_default === null ? [] : [`default ${row.column_default}`]),
        ].join(', '),
      ]),
  );
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** The single row of a result. */
function only<Row>(rows: Row[]): Row {
  const [row, ...rest] = rows;
  if (row === undefined || rest.length > 0)
    throw new Error(`Expected one row, got ${String(rows.length)}.`);
  return row;
}

describe.skipIf(!testDatabaseUrl)('auth schema on PostgreSQL', () => {
  let database: TestDatabase;

  const query = async <Row extends object>(text: string, values?: unknown[]) =>
    (await database.pool.query<Row>(text, values)).rows;

  /** Catalog fingerprint of the public schema: tables, columns, constraints and indexes. */
  const fingerprint = async () => ({
    columns: await query(
      `SELECT table_name, column_name, data_type, is_nullable, column_default
         FROM information_schema.columns WHERE table_schema = 'public'
        ORDER BY table_name, column_name`,
    ),
    constraints: await query(
      `SELECT conrelid::regclass::text AS table_name, conname, pg_get_constraintdef(oid) AS definition
         FROM pg_constraint
        -- PostgreSQL 18 also lists NOT NULL here (contype 'n'); the columns cover it.
        WHERE connamespace = 'public'::regnamespace AND contype <> 'n'
        ORDER BY 1, 2`,
    ),
    indexes: await query(
      `SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'
        ORDER BY 1, 2`,
    ),
  });

  beforeAll(async () => {
    database = await createTestDatabase();
  });

  afterAll(async () => {
    await database.drop();
  });

  it('applies the migration to an empty PostgreSQL 18', async () => {
    const { server_version_num: version } = only(
      await query<{ server_version_num: string }>('SHOW server_version_num'),
    );
    expect(Number(version)).toBeGreaterThanOrEqual(180000);
    expect(
      await query(`SELECT 1 FROM information_schema.tables WHERE table_schema = 'public'`),
    ).toEqual([]);

    await migrate(drizzle({ client: database.pool }), { migrationsFolder });

    const tables = await query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`,
    );
    expect(tables.map((row) => row.table_name)).toEqual(authTables);
  });

  it('creates the columns Better Auth 1.7.30 and the invite admission need', async () => {
    const { columns } = await fingerprint();
    const rows = columns as ColumnRow[];
    const timestamp = 'timestamp without time zone';
    const timestamptz = 'timestamp with time zone';

    expect(describeColumns(rows, 'user')).toEqual({
      id: 'text, not null',
      name: 'text, not null',
      email: 'text, not null',
      email_verified: 'boolean, not null, default false',
      image: 'text, null',
      created_at: `${timestamp}, not null, default now()`,
      updated_at: `${timestamp}, not null, default now()`,
    });
    expect(describeColumns(rows, 'session')).toEqual({
      id: 'text, not null',
      expires_at: `${timestamp}, not null`,
      token: 'text, not null',
      created_at: `${timestamp}, not null, default now()`,
      updated_at: `${timestamp}, not null`,
      ip_address: 'text, null',
      user_agent: 'text, null',
      user_id: 'text, not null',
    });
    expect(describeColumns(rows, 'account')).toEqual({
      id: 'text, not null',
      account_id: 'text, not null',
      provider_id: 'text, not null',
      user_id: 'text, not null',
      access_token: 'text, null',
      refresh_token: 'text, null',
      id_token: 'text, null',
      access_token_expires_at: `${timestamp}, null`,
      refresh_token_expires_at: `${timestamp}, null`,
      scope: 'text, null',
      password: 'text, null',
      created_at: `${timestamp}, not null, default now()`,
      updated_at: `${timestamp}, not null`,
    });
    expect(describeColumns(rows, 'verification')).toEqual({
      id: 'text, not null',
      identifier: 'text, not null',
      value: 'text, not null',
      expires_at: `${timestamp}, not null`,
      created_at: `${timestamp}, not null, default now()`,
      updated_at: `${timestamp}, not null, default now()`,
    });
    expect(describeColumns(rows, 'rate_limit')).toEqual({
      id: 'text, not null',
      key: 'text, not null',
      count: 'integer, not null',
      last_request: 'bigint, not null',
    });
    // Email, token hash, expiry and consumption time; no column for the token itself.
    expect(describeColumns(rows, 'stage_invite')).toEqual({
      id: 'uuid, not null, default gen_random_uuid()',
      email: 'text, not null',
      token_hash: 'text, not null',
      expires_at: `${timestamptz}, not null`,
      consumed_at: `${timestamptz}, null`,
      created_at: `${timestamptz}, not null, default now()`,
    });
  });

  it('creates the keys, constraints and only the cited indexes', async () => {
    const { constraints, indexes } = await fingerprint();

    expect(constraints).toEqual([
      {
        table_name: 'account',
        conname: 'account_pkey',
        definition: 'PRIMARY KEY (id)',
      },
      {
        table_name: 'account',
        conname: 'account_user_id_user_id_fk',
        definition: 'FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE',
      },
      { table_name: 'rate_limit', conname: 'rate_limit_key_unique', definition: 'UNIQUE (key)' },
      { table_name: 'rate_limit', conname: 'rate_limit_pkey', definition: 'PRIMARY KEY (id)' },
      { table_name: 'session', conname: 'session_pkey', definition: 'PRIMARY KEY (id)' },
      { table_name: 'session', conname: 'session_token_unique', definition: 'UNIQUE (token)' },
      {
        table_name: 'session',
        conname: 'session_user_id_user_id_fk',
        definition: 'FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE',
      },
      {
        table_name: 'stage_invite',
        conname: 'stage_invite_email_normalized',
        definition: 'CHECK ((email = lower(btrim(email))))',
      },
      {
        table_name: 'stage_invite',
        conname: 'stage_invite_expires_after_creation',
        definition: 'CHECK ((expires_at > created_at))',
      },
      { table_name: 'stage_invite', conname: 'stage_invite_pkey', definition: 'PRIMARY KEY (id)' },
      {
        table_name: 'stage_invite',
        conname: 'stage_invite_token_hash_sha256',
        definition: "CHECK ((token_hash ~ '^[0-9a-f]{64}$'::text))",
      },
      {
        table_name: 'stage_invite',
        conname: 'stage_invite_token_hash_unique',
        definition: 'UNIQUE (token_hash)',
      },
      { table_name: '"user"', conname: 'user_email_unique', definition: 'UNIQUE (email)' },
      { table_name: '"user"', conname: 'user_pkey', definition: 'PRIMARY KEY (id)' },
      { table_name: 'verification', conname: 'verification_pkey', definition: 'PRIMARY KEY (id)' },
    ]);

    // Indexes that back no constraint; each one is cited in src/auth/schema.ts.
    const constraintNames = new Set(constraints.map((row) => (row as { conname: string }).conname));
    expect(
      indexes.filter((row) => !constraintNames.has((row as { indexname: string }).indexname)),
    ).toEqual([
      {
        tablename: 'account',
        indexname: 'account_userId_idx',
        indexdef: 'CREATE INDEX "account_userId_idx" ON public.account USING btree (user_id)',
      },
      {
        tablename: 'session',
        indexname: 'session_userId_idx',
        indexdef: 'CREATE INDEX "session_userId_idx" ON public.session USING btree (user_id)',
      },
      {
        tablename: 'verification',
        indexname: 'verification_identifier_idx',
        indexdef:
          'CREATE INDEX verification_identifier_idx ON public.verification USING btree (identifier)',
      },
    ]);
  });

  it('needs no extension beyond standard PostgreSQL', async () => {
    const extensions = await query<{ extname: string }>('SELECT extname FROM pg_extension');
    expect(extensions.map((row) => row.extname)).toEqual(['plpgsql']);
  });

  it('treats a second run of the migrator as a no-op', async () => {
    const before = await fingerprint();
    const journal = 'SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id';
    const appliedBefore = await query(journal);
    expect(appliedBefore).toHaveLength(1);

    await migrate(drizzle({ client: database.pool }), { migrationsFolder });

    expect(await query(journal)).toEqual(appliedBefore);
    expect(await fingerprint()).toEqual(before);
  });

  it('stores an invite as normalized email, token hash, expiry and consumption time', async () => {
    const db = drizzle({ client: database.pool });
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    const invite = only(
      await db
        .insert(stageInvite)
        .values({ email: 'tester@example.com', tokenHash: sha256Hex(token), expiresAt })
        .returning(),
    );
    expect(invite.consumedAt).toBeNull();

    // The conditional consumption of the sign-up hook: one row while unconsumed, none after.
    const consume = () =>
      database.pool.query(
        `UPDATE stage_invite SET consumed_at = now()
          WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > now()`,
        [sha256Hex(token)],
      );
    expect((await consume()).rowCount).toBe(1);
    expect((await consume()).rowCount).toBe(0);

    const stored = only(await db.select().from(stageInvite).where(eq(stageInvite.id, invite.id)));
    expect(stored).toMatchObject({
      email: 'tester@example.com',
      tokenHash: sha256Hex(token),
      expiresAt,
    });
    expect(stored.consumedAt).toBeInstanceOf(Date);

    // The token itself appears in no column of the row.
    const row = only(
      await query<{ json: string }>(
        'SELECT to_jsonb(stage_invite.*)::text AS json FROM stage_invite WHERE id = $1',
        [invite.id],
      ),
    );
    expect(row.json).not.toContain(token);
  });

  it('rejects an invite that breaks a stage_invite constraint', async () => {
    const insert = (email: string, tokenHash: string, expires = "now() + interval '7 days'") =>
      database.pool.query(
        `INSERT INTO stage_invite (email, token_hash, expires_at) VALUES ($1, $2, ${expires})`,
        [email, tokenHash],
      );
    const hash = sha256Hex(randomBytes(32).toString('base64url'));

    await expect(insert('Tester@Example.com', hash)).rejects.toMatchObject({
      code: '23514',
      constraint: 'stage_invite_email_normalized',
    });
    await expect(insert(' tester@example.com', hash)).rejects.toMatchObject({
      code: '23514',
      constraint: 'stage_invite_email_normalized',
    });
    // A plaintext token (base64url, 43 characters) is not a SHA-256 hex digest.
    await expect(
      insert('tester@example.com', randomBytes(32).toString('base64url')),
    ).rejects.toMatchObject({ code: '23514', constraint: 'stage_invite_token_hash_sha256' });
    await expect(insert('tester@example.com', hash.toUpperCase())).rejects.toMatchObject({
      code: '23514',
      constraint: 'stage_invite_token_hash_sha256',
    });
    await expect(insert('tester@example.com', hash, 'now()')).rejects.toMatchObject({
      code: '23514',
      constraint: 'stage_invite_expires_after_creation',
    });

    await insert('tester@example.com', hash);
    await expect(insert('other@example.com', hash)).rejects.toMatchObject({
      code: '23505',
      constraint: 'stage_invite_token_hash_unique',
    });
  });

  it('enforces the unique keys and cascades a user deletion', async () => {
    const db = drizzle({ client: database.pool });
    await db.insert(user).values({ id: 'user-1', name: 'Tester', email: 'user1@example.com' });

    await expect(
      database.pool.query(
        `INSERT INTO "user" (id, name, email) VALUES ('user-2', 'Other', 'user1@example.com')`,
      ),
    ).rejects.toMatchObject({ code: '23505', constraint: 'user_email_unique' });

    const insertSession = (id: string, token: string, userId: string) =>
      database.pool.query(
        `INSERT INTO session (id, expires_at, token, updated_at, user_id)
         VALUES ($1, now() + interval '7 days', $2, now(), $3)`,
        [id, token, userId],
      );
    await insertSession('session-1', 'token-1', 'user-1');
    await expect(insertSession('session-2', 'token-1', 'user-1')).rejects.toMatchObject({
      code: '23505',
      constraint: 'session_token_unique',
    });
    await expect(insertSession('session-3', 'token-3', 'missing-user')).rejects.toMatchObject({
      code: '23503',
      constraint: 'session_user_id_user_id_fk',
    });

    await database.pool.query(
      `INSERT INTO account (id, account_id, provider_id, user_id, password, updated_at)
       VALUES ('account-1', 'user-1', 'credential', 'user-1', 'password-hash', now())`,
    );
    await expect(
      database.pool.query(
        `INSERT INTO account (id, account_id, provider_id, user_id, updated_at)
         VALUES ('account-2', 'x', 'credential', 'missing-user', now())`,
      ),
    ).rejects.toMatchObject({ code: '23503', constraint: 'account_user_id_user_id_fk' });

    const insertRateLimit = (id: string) =>
      database.pool.query(
        `INSERT INTO rate_limit (id, key, count, last_request) VALUES ($1, '192.0.2.1|/sign-in/email', 1, $2)`,
        [id, Date.now()],
      );
    await insertRateLimit('rate-1');
    await expect(insertRateLimit('rate-2')).rejects.toMatchObject({
      code: '23505',
      constraint: 'rate_limit_key_unique',
    });

    await db.delete(user).where(eq(user.id, 'user-1'));
    expect(await query(`SELECT id FROM session WHERE user_id = 'user-1'`)).toEqual([]);
    expect(await query(`SELECT id FROM account WHERE user_id = 'user-1'`)).toEqual([]);
  });
});
