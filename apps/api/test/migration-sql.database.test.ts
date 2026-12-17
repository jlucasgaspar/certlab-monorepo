import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { pushSchema } from 'drizzle-kit/api';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { describe, expect, it } from 'vitest';

import * as schema from '../src/auth/schema';
import { catalogFingerprint, createTestDatabase, runDatabaseTests } from './helpers/test-database';

// `db:check` compares the schema with the migration snapshots, never with the SQL that the
// migrator runs. This test builds one empty database from the committed SQL and another one
// straight from the schema, and compares their PostgreSQL catalogs: columns, constraint
// definitions (CHECK expressions included) and index definitions.

const migrationsFolder = join(import.meta.dirname, '..', 'migrations');

/** Catalog of a new empty database after setup runs on it. */
async function catalogAfter(setup: (db: NodePgDatabase) => Promise<unknown>) {
  const database = await createTestDatabase();
  try {
    await setup(drizzle({ client: database.pool }));
    return await catalogFingerprint(database.pool);
  } finally {
    await database.drop();
  }
}

/** Catalogs built from the schema and from the SQL of the migrations in folder. */
const catalogs = (folder: string) =>
  Promise.all([
    catalogAfter(async (db) => (await pushSchema(schema, db, ['public'])).apply()),
    catalogAfter((db) => migrate(db, { migrationsFolder: folder })),
  ]);

describe.skipIf(!runDatabaseTests)('committed migration SQL on PostgreSQL', () => {
  it('builds exactly the schema from the committed SQL', async () => {
    const [fromSchema, fromSql] = await catalogs(migrationsFolder);
    expect(fromSql).toEqual(fromSchema);
  });

  it.each([
    [
      'a missing index',
      'CREATE INDEX "verification_identifier_idx" ON "verification" USING btree ("identifier");',
      'SELECT 1;',
    ],
    [
      'a changed CHECK expression',
      `CHECK ("stage_invite"."token_hash" ~ '^[0-9a-f]{64}$')`,
      `CHECK ("stage_invite"."token_hash" ~ '^[0-9a-f]{32}$')`,
    ],
    [
      'a changed timestamp precision',
      '"updated_at" timestamp DEFAULT now() NOT NULL\n);',
      '"updated_at" timestamp(0) DEFAULT now() NOT NULL\n);',
    ],
    [
      'a column turned into a generated column',
      '"value" text NOT NULL,',
      '"value" text GENERATED ALWAYS AS ("identifier") STORED NOT NULL,',
    ],
  ])('fails when only the SQL drifts from the schema: %s', async (_, from, to) => {
    const workDir = await mkdtemp(join(tmpdir(), 'certlab-migration-sql-'));
    try {
      const folder = join(workDir, 'migrations');
      await cp(migrationsFolder, folder, { recursive: true });
      const sqlFile = join(folder, '0000_auth_schema.sql');
      const sql = await readFile(sqlFile, 'utf8');
      expect(sql).toContain(from);
      await writeFile(sqlFile, sql.split(from).join(to));

      const [fromSchema, fromSql] = await catalogs(folder);
      expect(fromSql).not.toEqual(fromSchema);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
