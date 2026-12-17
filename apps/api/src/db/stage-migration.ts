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

/** A failure of the database or of the driver in one phase of the step. */
export class MigrationPhaseError extends Error {
  override name = 'MigrationPhaseError';
  constructor(
    readonly phase: string,
    cause: unknown,
  ) {
    super(`${phase} failed`, { cause });
  }
}

/** Runs fn as one phase of the step: an error other than MigrationStepError names the phase. */
export async function inPhase<T>(phase: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof MigrationStepError || error instanceof MigrationPhaseError) throw error;
    throw new MigrationPhaseError(phase, error);
  }
}

/**
 * A message that is safe to print in a public log: fixed text, the phase and a code. Never the text of
 * the server or of the driver, which can hold the host, the role or a value of the database (a failed
 * type conversion quotes the value). A server error keeps its SQLSTATE, also when Drizzle wraps it; a
 * client error, such as DNS, TLS or a lost connection, keeps only its code.
 */
export function describeError(error: unknown): string {
  if (error instanceof MigrationStepError) return error.message;
  const phase = error instanceof MigrationPhaseError ? error.phase : 'step';
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof pg.DatabaseError) {
      return `${phase} failed with SQLSTATE ${/^[0-9A-Z]{5}$/.test(cause.code ?? '') ? String(cause.code) : 'unknown'}.`;
    }
  }
  const root = error instanceof MigrationPhaseError ? error.cause : error;
  const code = (root as { code?: unknown } | null)?.code;
  return `${phase} failed with client error ${typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'unknown'}.`;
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

export interface MigratedSchema {
  /** Tags applied by this run, in order. Empty when the schema was already current. */
  applied: string[];
  /** Tag of the newest applied migration, or its hash prefix when this revision does not have it. */
  schemaRevision: string;
}

export interface MigrationResult extends MigratedSchema {
  checks: VerifyCheck[];
}

export interface MigrationOptions {
  migrationsFolder: string;
  /** The role the session must have before anything runs: certlab_migrator in stage. */
  role: string;
  /**
   * Called as soon as the migrations committed, before the grants, so the schema revision is reported
   * even when a later phase fails.
   */
  onMigrated?: (schema: MigratedSchema) => Promise<void> | void;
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
  // The journal is edited by hand in a recovery: check the types at run time, before the order check
  // compares them and before anything reaches the database (the migrator stores `when` as a bigint).
  for (const entry of journal.entries) {
    const when: unknown = entry.when;
    if (typeof when !== 'number' || !Number.isSafeInteger(when) || when < 0) {
      throw new MigrationStepError(
        `The repository journal entry ${entry.tag} has a when that is not a non-negative integer.`,
      );
    }
  }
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
      `${stale.tag} (${String(stale.when)}) is not applied and is not newer than the newest applied migration (${String(newest)}), so the migrator would skip it. Classify it before you change any timestamp: docs/stage-api-deploy.md#fix-a-rejected-timestamp.`,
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

  // Before any write: a privileged URL stored by mistake would make the journal and the tables belong
  // to the wrong role, which a later run with the right URL cannot fix.
  const session = await inPhase('role check', () =>
    client.query<{ role: string }>('SELECT current_user AS role'),
  );
  if (session.rows[0]?.role !== options.role) {
    throw new MigrationStepError(
      `The session role is not ${options.role}. Nothing was changed; fix the migration URL.`,
    );
  }

  await inPhase('lock', async () => {
    // The client belongs to the caller: its lock_timeout is back as it was on both paths.
    const previous = await client.query<{ value: string }>(
      `SELECT current_setting('lock_timeout') AS value`,
    );
    const setLockTimeout = (value: string) =>
      client.query(`SELECT set_config('lock_timeout', $1, false)`, [value]);
    const restore = () => setLockTimeout(previous.rows[0]?.value ?? '0');
    await setLockTimeout(options.lockTimeout ?? '2min');
    try {
      await client.query(lockSql, [migrationLockKey]);
    } catch (error) {
      await restore().catch(() => undefined);
      if ((error as { code?: string }).code === '55P03') {
        throw new MigrationStepError(
          'Another migration holds the lock of this database. Wait for it and run again.',
        );
      }
      throw error;
    }
    try {
      await restore();
    } catch (error) {
      await client.query(unlockSql, [migrationLockKey]).catch(() => undefined);
      throw error;
    }
  });
  try {
    // Read under the lock, so no other migration can change the journal between the check and the
    // migrator.
    const pending = pendingMigrations(
      repository,
      await inPhase('journal read', () => readAppliedMigrations(client)),
    );

    await inPhase('migration', () =>
      migrate(drizzle({ client }), { migrationsFolder: options.migrationsFolder }),
    );
    // The batch has committed (or its outcome is unknown) from here on: a failed read is reported as a
    // phase of its own, which the runbook does not treat as "nothing changed".
    const applied = await inPhase('journal read after migration', () =>
      readAppliedMigrations(client),
    );
    const isApplied = (migration: RepositoryMigration) =>
      applied.some((row) => row.when === migration.when && row.hash === migration.hash);
    const missing = pending.filter((migration) => !isApplied(migration));
    if (missing.length > 0) {
      throw new MigrationStepError(
        `The migrator did not apply ${missing.map((migration) => migration.tag).join(', ')}.`,
      );
    }
    const newest = newestApplied(applied);
    const schema: MigratedSchema = {
      applied: pending.map((migration) => migration.tag),
      schemaRevision:
        newest === undefined
          ? 'none'
          : (repository.find(
              (migration) => migration.when === newest.when && migration.hash === newest.hash,
            )?.tag ?? `unknown (hash ${newest.hash.slice(0, 12)})`),
    };
    await options.onMigrated?.(schema);

    await inPhase('grants.sql', () => inTransaction(client, options.grantsSql));
    const checks = await inPhase(
      'verify-grants.sql',
      async () => (await client.query<VerifyCheck>(options.verifySql)).rows,
    );
    return { ...schema, checks };
  } finally {
    // The lock also ends with the session. A failed unlock must not hide the error of the step.
    await client.query(unlockSql, [migrationLockKey]).catch(() => undefined);
  }
}
