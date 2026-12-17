import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import pg from 'pg';

// The migration step of the stage pipeline (LAB-53): on one connection, as certlab_migrator, it takes
// an advisory lock, checks the journal, runs the Drizzle migrator, then grants.sql and
// verify-grants.sql. Order and recovery: docs/stage-api-deploy.md#migrations.
//
// It relies on how the pinned drizzle-orm 0.45 migrator works (apps/api/package.json pins it):
// `migrate` creates the journal schema and table, reads the newest applied row, and then runs every
// migration whose `when` is newer than that row, with its journal row, in one transaction. It skips
// an older or equal migration without an error, which the journal guard below turns into a failure.
// test/stage-migration.database.test.ts checks this behavior on PostgreSQL.

/** The Drizzle journal table (the default schema and table of `migrate`). */
const journalTable = 'drizzle.__drizzle_migrations';

/**
 * Key of the advisory lock that serializes migrations of one database. The GitHub concurrency group
 * already serializes the runs of the workflow; the lock also covers any other client of the database.
 */
export const migrationLockKey = 'certlab:stage-migration';
/** Takes and releases the lock, with migrationLockKey as $1. */
export const lockSql = 'SELECT pg_advisory_lock(hashtextextended($1, 0))';
export const unlockSql = 'SELECT pg_advisory_unlock(hashtextextended($1, 0))';

/** A failure that the step reports with its message, which never holds a credential. */
export class MigrationStepError extends Error {
  override name = 'MigrationStepError';
}

/**
 * A message that is safe to print: no host and no URL. A server error keeps its SQLSTATE and message,
 * also when Drizzle wraps it (its own message holds the query, not the server error). A client error,
 * such as a DNS or TLS failure, keeps only its code, because its message can name the host.
 */
export function describeError(error: unknown): string {
  if (error instanceof MigrationStepError) return error.message;
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof pg.DatabaseError) {
      return `PostgreSQL error ${cause.code ?? 'unknown'}: ${cause.message}`;
    }
  }
  const code = (error as { code?: unknown } | null)?.code;
  const name = error instanceof Error ? error.name : 'unknown';
  return `Client error ${typeof code === 'string' ? code : name} (details withheld, they can name the host).`;
}

export interface RepositoryMigration {
  tag: string;
  /** The `when` of the journal entry, in milliseconds. Drizzle stores it as `created_at`. */
  when: number;
  /** SHA-256 of the SQL file, as the Drizzle migrator computes it. */
  hash: string;
}

export interface AppliedMigration {
  when: number;
  hash: string;
}

export interface VerifyCheck {
  check_name: string;
  ok: boolean;
}

export interface MigrationResult {
  /** Tags applied by this run, in order. Empty when the schema was already current. */
  applied: string[];
  /** Tag of the newest applied migration, or its hash prefix when this revision does not have it. */
  schemaRevision: string;
  checks: VerifyCheck[];
}

export interface MigrationOptions {
  migrationsFolder: string;
  /** SQL that grants the runtime privileges, run in its own transaction after the migrator. */
  grantsSql: string;
  /** Read-only SQL that returns one `check_name`, `ok` row per runtime privilege check. */
  verifySql: string;
  /** How long to wait for the advisory lock before failing. */
  lockTimeout?: string;
}

interface JournalFile {
  entries: { idx: number; when: number; tag: string }[];
}

/** Reads the repository journal, with the hash that the migrator computes for each file. */
export async function readRepositoryMigrations(
  migrationsFolder: string,
): Promise<RepositoryMigration[]> {
  const journal = JSON.parse(
    await readFile(join(migrationsFolder, 'meta', '_journal.json'), 'utf8'),
  ) as JournalFile;
  const files = readMigrationFiles({ migrationsFolder });
  return journal.entries.map((entry, index) => {
    const file = files[index];
    if (file?.folderMillis !== entry.when) {
      throw new MigrationStepError(`The journal entry ${entry.tag} does not match its SQL file.`);
    }
    return { tag: entry.tag, when: entry.when, hash: file.hash };
  });
}

/**
 * Fails when the repository journal is not strictly ordered by timestamp, so two migrations that
 * share a timestamp, or a migration older than the one before it, never reach the database.
 */
export function checkJournalOrder(migrations: RepositoryMigration[]): void {
  migrations.forEach((migration, index) => {
    const previous = migrations[index - 1];
    if (previous === undefined) return;
    if (migration.when === previous.when) {
      throw new MigrationStepError(
        `The repository journal has two migrations with the timestamp ${String(migration.when)}: ${previous.tag} and ${migration.tag}.`,
      );
    }
    if (migration.when < previous.when) {
      throw new MigrationStepError(
        `The repository journal is out of order: ${migration.tag} (${String(migration.when)}) is older than ${previous.tag} (${String(previous.when)}).`,
      );
    }
  });
}

/**
 * Returns the migrations that are not applied yet. A migration counts as applied when the journal of
 * the database has a row with its timestamp and its hash. Fails when a pending migration is not
 * newer than the newest applied row: the migrator would skip it without an error.
 */
export function pendingMigrations(
  repository: RepositoryMigration[],
  applied: AppliedMigration[],
): RepositoryMigration[] {
  const newest = newestApplied(applied)?.when ?? -Infinity;
  const pending = repository.filter(
    (migration) =>
      !applied.some((row) => row.when === migration.when && row.hash === migration.hash),
  );
  const stale = pending.find((migration) => migration.when <= newest);
  if (stale !== undefined) {
    throw new MigrationStepError(
      `${stale.tag} (${String(stale.when)}) is not applied and is not newer than the newest applied migration (${String(newest)}), so the migrator would skip it. Give it a newer timestamp, or restore the SQL of an applied migration.`,
    );
  }
  return pending;
}

/** The applied row with the newest timestamp, the one that the migrator compares with. */
function newestApplied(applied: AppliedMigration[]): AppliedMigration | undefined {
  return applied.reduce<AppliedMigration | undefined>(
    (current, row) => (current === undefined || row.when > current.when ? row : current),
    undefined,
  );
}

/** Rows of the database journal, or none when the migrator never ran on this database. */
async function readAppliedMigrations(client: pg.Client): Promise<AppliedMigration[]> {
  const exists = await client.query<{ exists: boolean }>(
    'SELECT to_regclass($1) IS NOT NULL AS exists',
    [journalTable],
  );
  if (exists.rows[0]?.exists !== true) return [];
  const rows = await client.query<{ created_at: string; hash: string }>(
    `SELECT created_at, hash FROM ${journalTable}`,
  );
  return rows.rows.map((row) => ({ when: Number(row.created_at), hash: row.hash }));
}

/** Runs sql in a transaction of its own and rolls it back on error. */
async function inTransaction(client: pg.Client, sql: string) {
  await client.query('BEGIN');
  try {
    await client.query(sql);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

/**
 * Runs the migration step on client, which must be connected through a direct (not pooled)
 * endpoint: the advisory lock belongs to the session.
 */
export async function runStageMigration(
  client: pg.Client,
  options: MigrationOptions,
): Promise<MigrationResult> {
  const repository = await readRepositoryMigrations(options.migrationsFolder);
  checkJournalOrder(repository);

  await client.query(`SELECT set_config('lock_timeout', $1, false)`, [
    options.lockTimeout ?? '2min',
  ]);
  try {
    await client.query(lockSql, [migrationLockKey]);
  } catch (error) {
    if ((error as { code?: string }).code === '55P03') {
      throw new MigrationStepError(
        'Another migration holds the lock of this database. Wait for it and run again.',
      );
    }
    throw error;
  }
  try {
    await client.query('RESET lock_timeout');
    // Read under the lock, so no other migration can change the journal between the check and the
    // migrator.
    const pending = pendingMigrations(repository, await readAppliedMigrations(client));

    await migrate(drizzle({ client }), { migrationsFolder: options.migrationsFolder });
    const applied = await readAppliedMigrations(client);
    const missing = pending.filter(
      (migration) => !applied.some((row) => row.hash === migration.hash),
    );
    if (missing.length > 0) {
      throw new MigrationStepError(
        `The migrator did not apply ${missing.map((migration) => migration.tag).join(', ')}.`,
      );
    }

    await inTransaction(client, options.grantsSql);
    const checks = (await client.query<VerifyCheck>(options.verifySql)).rows;

    const newest = newestApplied(applied);
    const schemaRevision =
      newest === undefined
        ? 'none'
        : (repository.find((migration) => migration.hash === newest.hash)?.tag ??
          `unknown (hash ${newest.hash.slice(0, 12)})`);
    return { applied: pending.map((migration) => migration.tag), schemaRevision, checks };
  } finally {
    // The lock also ends with the session. A failed unlock must not hide the error of the step.
    await client.query(unlockSql, [migrationLockKey]).catch(() => undefined);
  }
}
