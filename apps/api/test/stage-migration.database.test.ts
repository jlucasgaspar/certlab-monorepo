import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';

import {
  describeError,
  lockSql,
  MigrationPhaseError,
  migrationLockKey,
  MigrationStepError,
  runStageMigration,
  unlockSql,
  type MigrationOptions,
} from '../src/infrastructure/db/stage-migration';
import { committedTags, migrateStage } from './helpers/migrate-stage';
import {
  catalogFingerprint,
  createTestDatabase,
  parseTestDatabaseUrl,
  runDatabaseTests,
  type TestDatabase,
} from './helpers/test-database';

// The migration step of the stage pipeline (LAB-53) on a disposable PostgreSQL 18, as a superuser of
// a throwaway database: a clean apply, a re-run, a failing batch, the journal guard, the lock and the
// command of the workflow. test/db-roles.database.test.ts runs the same step as certlab_migrator with
// the real grants.sql and verify-grants.sql.

const apiRoot = join(import.meta.dirname, '..');
const migrationsFolder = join(apiRoot, 'migrations');
// The real grants.sql runs only as certlab_migrator; these tests stand in for it.
const stubs = { grantsSql: 'SELECT 1', verifySql: `SELECT 'stub' AS check_name, true AS ok` };

interface FixtureMigration {
  tag: string;
  when: number;
  sql: string;
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  // Every cleanup runs, also after one fails; the failures are reported together at the end.
  const errors: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch((error: unknown) => errors.push(error));
  }
  if (errors.length > 0) throw new AggregateError(errors, 'A cleanup of the test failed.');
});

/** A new empty database and a client on it. */
async function database(): Promise<{ db: TestDatabase; client: pg.Client }> {
  const db = await createTestDatabase();
  // Cleanups run in reverse order: the clients end before the database is dropped.
  cleanups.push(() => db.drop());
  const client = await connect(db);
  return { db, client };
}

async function connect(db: TestDatabase) {
  const url = process.env.CERTLAB_TEST_DATABASE_URL ?? '';
  const client = new pg.Client({ ...parseTestDatabaseUrl(url), database: db.name });
  await client.connect();
  cleanups.push(() => client.end());
  return client;
}

/** A migrations folder with these migrations, in this journal order. */
async function migrations(entries: FixtureMigration[]) {
  const folder = await mkdtemp(join(tmpdir(), 'certlab-stage-migration-'));
  cleanups.push(() => rm(folder, { recursive: true, force: true }));
  await mkdir(join(folder, 'meta'));
  for (const entry of entries) await writeFile(join(folder, `${entry.tag}.sql`), entry.sql);
  const journal = {
    version: '7',
    dialect: 'postgresql',
    entries: entries.map((entry, idx) => ({
      idx,
      version: '7',
      when: entry.when,
      tag: entry.tag,
      breakpoints: true,
    })),
  };
  await writeFile(join(folder, 'meta', '_journal.json'), JSON.stringify(journal));
  return folder;
}

/** The role of the test sessions, a superuser of the throwaway server. */
const testRole = String(
  parseTestDatabaseUrl(
    process.env.CERTLAB_TEST_DATABASE_URL ?? 'postgres://postgres@localhost/postgres',
  ).user,
);

const run = (client: pg.Client, folder: string, options: Partial<MigrationOptions> = {}) =>
  runStageMigration(client, { migrationsFolder: folder, role: testRole, ...stubs, ...options });

/** Everything a migration step can change: the public catalog, the schemas and the journal rows. */
async function databaseState(client: pg.Client, db: TestDatabase) {
  const schemas = await client.query<{ nspname: string }>(
    `SELECT nspname FROM pg_namespace WHERE nspname IN ('drizzle', 'public') ORDER BY 1`,
  );
  const journal = schemas.rows.some((row) => row.nspname === 'drizzle')
    ? (
        await client.query(
          'SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id',
        )
      ).rows
    : null;
  return { schemas: schemas.rows, journal, catalog: await catalogFingerprint(db.pool) };
}

const tablesOf = async (db: TestDatabase) =>
  (await catalogFingerprint(db.pool)).tables.map((table) => table.table_name);

const a = { tag: '0000_a', when: 1_000, sql: 'CREATE TABLE "a" ("id" integer);' };
const b = { tag: '0001_b', when: 3_000, sql: 'CREATE TABLE "b" ("id" integer);' };

describe.skipIf(!runDatabaseTests)(
  'migration step of the stage pipeline',
  { timeout: 30_000 },
  () => {
    it('applies every migration to a clean database, then is a no-op on a re-run', async () => {
      const { db, client } = await database();

      const tags = await committedTags();
      const first = await run(client, migrationsFolder);
      expect(first).toEqual({
        applied: tags,
        schemaRevision: tags.at(-1),
        checks: [{ check_name: 'stub', ok: true }],
      });
      const after = await databaseState(client, db);
      expect(after.journal).toHaveLength(tags.length);

      const second = await run(client, migrationsFolder);
      expect(second).toMatchObject({ applied: [], schemaRevision: tags.at(-1) });
      expect(await databaseState(client, db)).toEqual(after);
    });

    it('rolls back the whole batch, journal rows included, when the second migration fails', async () => {
      const { db, client } = await database();
      const folder = await migrations([
        a,
        // A failed cast quotes the value in the server message: a stand-in for data of stage.
        { tag: '0001_broken', when: 2_000, sql: `SELECT 'fictitious-stage-value'::integer;` },
      ]);

      const failure = run(client, folder);
      const error = await failure.catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(MigrationPhaseError);
      // What the command of the workflow prints: the phase and the SQLSTATE, never the server text.
      expect(describeError(error)).toBe('migration failed with SQLSTATE 22P02.');
      expect(await tablesOf(db)).toEqual([]);
      // Only the journal schema and table, which the migrator creates before its transaction, remain.
      expect((await client.query('SELECT * FROM drizzle.__drizzle_migrations')).rows).toEqual([]);

      // The fixed migration then applies the whole batch.
      const fixed = await migrations([a, { tag: '0001_fixed', when: 2_000, sql: 'SELECT 1;' }]);
      expect(await run(client, fixed)).toMatchObject({ applied: ['0000_a', '0001_fixed'] });
    });

    it('runs the grants after the migrations commit, in a transaction of their own', async () => {
      const { db, client } = await database();
      const folder = await migrations([a]);

      const migrated: unknown[] = [];
      const error = await run(client, folder, {
        grantsSql: 'CREATE TABLE "grants_marker" ("id" integer); SELECT 1/0',
        onMigrated: (schema) => {
          migrated.push(schema);
        },
      }).catch((caught: unknown) => caught);
      expect(describeError(error)).toBe('grants.sql failed with SQLSTATE 22012.');
      // The schema revision was reported before the grants failed.
      expect(migrated).toEqual([{ applied: ['0000_a'], schemaRevision: '0000_a' }]);
      // The migration stays applied; the next run migrates nothing and runs the grants again.
      expect(await tablesOf(db)).toEqual(['a']);
      expect(await run(client, folder)).toMatchObject({ applied: [], schemaRevision: '0000_a' });
    });

    it.each([
      [
        'a pending migration older than the newest applied one',
        [a, b],
        [a, { tag: '0002_c', when: 2_000, sql: 'CREATE TABLE "c" ("id" integer);' }, b],
        /0002_c \(2000\) is not applied and is not newer than the newest applied migration \(3000\)/,
      ],
      [
        'a pending migration with the timestamp of the newest applied one',
        [a, b],
        [a, { tag: '0001_b2', when: 3_000, sql: 'CREATE TABLE "b2" ("id" integer);' }],
        /0001_b2 \(3000\) is not applied and is not newer than the newest applied migration \(3000\)/,
      ],
      [
        'an applied migration whose SQL changed',
        [a, b],
        [a, { ...b, sql: 'CREATE TABLE "b" ("id" bigint);' }],
        /0001_b \(3000\) is not applied and is not newer than the newest applied migration \(3000\)/,
      ],
      [
        'two migrations with the same timestamp in the repository journal',
        [a],
        [a, b, { tag: '0002_c', when: 3_000, sql: 'CREATE TABLE "c" ("id" integer);' }],
        /two migrations with the timestamp 3000: 0001_b and 0002_c/,
      ],
      [
        'a repository journal out of order',
        [a],
        [a, b, { tag: '0002_c', when: 2_000, sql: 'CREATE TABLE "c" ("id" integer);' }],
        /out of order: 0002_c \(2000\) is older than 0001_b \(3000\)/,
      ],
    ])('stops before it changes the database: %s', async (_, applied, repository, message) => {
      const { db, client } = await database();
      await run(client, await migrations(applied));
      const before = await databaseState(client, db);

      const failure = run(client, await migrations(repository));
      await expect(failure).rejects.toBeInstanceOf(MigrationStepError);
      await expect(failure).rejects.toThrow(message);
      expect(await databaseState(client, db)).toEqual(before);
    });

    it('resumes once the pending migration gets a timestamp newer than every applied one', async () => {
      const { client } = await database();
      await run(client, await migrations([a, b]));
      const c = { tag: '0002_c', when: 2_000, sql: 'CREATE TABLE "c" ("id" integer);' };
      await expect(run(client, await migrations([a, c, b]))).rejects.toThrow(/0002_c \(2000\)/);

      // The fix of the runbook: only the pending entry changes, its `when` past the newest applied
      // one and its place at the end of the journal. The applied entries stay as they are.
      const resumed = await run(client, await migrations([a, b, { ...c, when: 4_000 }]));
      expect(resumed).toMatchObject({ applied: ['0002_c'], schemaRevision: '0002_c' });
    });

    it('names the revision by timestamp and hash when two migrations have the same SQL', async () => {
      const { client } = await database();
      const same = 'SELECT 1;';
      const result = await run(
        client,
        await migrations([
          { tag: '0000_first', when: 1_000, sql: same },
          { tag: '0001_second', when: 2_000, sql: same },
        ]),
      );
      expect(result).toMatchObject({
        applied: ['0000_first', '0001_second'],
        schemaRevision: '0001_second',
      });
    });

    it('stops a journal whose when is not an integer before it creates anything', async () => {
      const { db, client } = await database();
      const before = await databaseState(client, db);
      // A hand edit that writes the timestamp as text: equal to 3000 for the order check, not a number.
      const text = { ...b, when: '3000' as unknown as number };

      await expect(run(client, await migrations([a, text]))).rejects.toThrow(
        'The repository journal entry 0001_b has a when that is not a non-negative integer.',
      );
      expect(await databaseState(client, db)).toEqual(before);
      expect(before.journal).toBeNull();
    });

    it('names the journal read after the migration as a phase of its own', async () => {
      const { db, client } = await database();
      // Fails the read of the journal rows after the migrator committed. On a clean database the read
      // before the migrator finds no journal table and selects no row, so this is the first select.
      const query = client.query.bind(client) as (text: unknown, values?: unknown) => unknown;
      let reads = 0;
      Object.assign(client, {
        query: (text: unknown, values?: unknown) => {
          if (typeof text === 'string' && text.startsWith('SELECT created_at, hash FROM')) {
            reads += 1;
            if (reads === 1) return Promise.reject(new Error('lost'));
          }
          return query(text, values);
        },
      });

      const error = await run(client, await migrations([a])).catch((caught: unknown) => caught);
      expect(describeError(error)).toBe(
        'journal read after migration failed with client error unknown.',
      );
      // The batch committed before the read failed.
      expect(await tablesOf(db)).toEqual(['a']);
    });

    it('stops a duplicate timestamp before the migrator creates anything on a clean database', async () => {
      const { db, client } = await database();
      const before = await databaseState(client, db);

      await expect(run(client, await migrations([a, { ...b, when: a.when }]))).rejects.toThrow(
        /two migrations with the timestamp 1000/,
      );
      expect(await databaseState(client, db)).toEqual(before);
      expect(before.journal).toBeNull();
    });

    it('serializes two steps that start at the same time', async () => {
      const { db, client } = await database();
      const other = await connect(db);

      const results = await Promise.all([
        run(client, migrationsFolder),
        run(other, migrationsFolder),
      ]);
      const tags = await committedTags();
      expect(results.map((result) => result.applied).sort()).toEqual([[], tags]);
      expect((await databaseState(client, db)).journal).toHaveLength(tags.length);
    });

    it('waits for the lock, and fails without a change when it does not get it in time', async () => {
      const { db, client } = await database();
      const holder = await connect(db);
      await holder.query(lockSql, [migrationLockKey]);
      const before = await databaseState(client, db);

      await expect(run(client, migrationsFolder, { lockTimeout: '200ms' })).rejects.toThrow(
        /Another migration holds the lock/,
      );
      expect(await databaseState(client, db)).toEqual(before);

      const waiting = run(client, migrationsFolder);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect((await databaseState(holder, db)).journal).toBeNull();
      await holder.query(unlockSql, [migrationLockKey]);
      expect(await waiting).toMatchObject({ applied: await committedTags() });
    });

    it('gives the session back with the lock_timeout of the caller, also when the lock times out', async () => {
      const { db, client } = await database();
      const holder = await connect(db);
      const lockTimeout = async () =>
        (await client.query<{ value: string }>(`SELECT current_setting('lock_timeout') AS value`))
          .rows[0]?.value;
      await client.query(`SET lock_timeout = '7s'`);

      await holder.query(lockSql, [migrationLockKey]);
      await expect(run(client, migrationsFolder, { lockTimeout: '200ms' })).rejects.toThrow(
        /Another migration holds the lock/,
      );
      expect(await lockTimeout()).toBe('7s');

      await holder.query(unlockSql, [migrationLockKey]);
      await run(client, migrationsFolder, { lockTimeout: '200ms' });
      expect(await lockTimeout()).toBe('7s');
    });

    it('releases the lock when the lock_timeout of the caller cannot be restored', async () => {
      const { db, client } = await database();
      const other = await connect(db);
      // Fails the second set_config of the lock phase, the one that restores the caller's value.
      const query = client.query.bind(client) as (text: unknown, values?: unknown) => unknown;
      let sets = 0;
      Object.assign(client, {
        query: (text: unknown, values?: unknown) => {
          if (typeof text === 'string' && text.includes(`set_config('lock_timeout'`)) {
            sets += 1;
            if (sets === 2) return Promise.reject(new Error('lost'));
          }
          return query(text, values);
        },
      });

      const error = await run(client, migrationsFolder).catch((caught: unknown) => caught);
      expect(describeError(error)).toBe('lock failed with client error unknown.');
      const free = await other.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked',
        [migrationLockKey],
      );
      expect(free.rows[0]?.locked).toBe(true);
    });

    it('the command of the workflow stops a session of another role before any change', async () => {
      const { db, client } = await database();
      const before = await databaseState(client, db);
      const server = new URL(process.env.CERTLAB_TEST_DATABASE_URL ?? '');
      server.pathname = `/${db.name}`;
      const workDir = await mkdtemp(join(tmpdir(), 'certlab-stage-migration-cli-'));
      cleanups.push(() => rm(workDir, { recursive: true, force: true }));
      const summary = join(workDir, 'summary.md');
      await writeFile(summary, '');

      // The command expects certlab_migrator; the session is the superuser of the test.
      const result = migrateStage({
        CERTLAB_MIGRATION_DATABASE_URL: server.href,
        GITHUB_STEP_SUMMARY: summary,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toBe(
        'Migration step failed: The session role is not certlab_migrator. Nothing was changed; fix the migration URL.\n',
      );
      expect(result.stdout).toBe('');
      expect(await readFile(summary, 'utf8')).toBe('');
      expect(await databaseState(client, db)).toEqual(before);
      expect(before.journal).toBeNull();
    });
  },
);
