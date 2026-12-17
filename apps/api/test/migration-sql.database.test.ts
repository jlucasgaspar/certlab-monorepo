import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { pushSchema } from 'drizzle-kit/api';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, describe, expect, it } from 'vitest';

import * as schema from '../src/auth/schema';
import { createTestDatabase, runDatabaseTests, type TestDatabase } from './helpers/test-database';

// `db:check` compares the schema with the migration snapshots, never with the SQL that the
// migrator runs. This test applies the committed SQL to an empty database and asks drizzle-kit
// for the statements that would bring that database to the schema: there must be none.

const migrationsFolder = join(import.meta.dirname, '..', 'migrations');

describe.skipIf(!runDatabaseTests)('committed migration SQL on PostgreSQL', () => {
  const databases: TestDatabase[] = [];
  const workDirs: string[] = [];

  /** Statements that would bring a database migrated from folder to the schema. */
  const pendingStatements = async (folder: string) => {
    const database = await createTestDatabase();
    databases.push(database);
    const db = drizzle({ client: database.pool });
    await migrate(db, { migrationsFolder: folder });
    return (await pushSchema(schema, db, ['public'])).statementsToExecute;
  };

  afterAll(async () => {
    await Promise.all(databases.map((database) => database.drop()));
    await Promise.all(workDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it('builds exactly the schema from the committed SQL', async () => {
    expect(await pendingStatements(migrationsFolder)).toEqual([]);
  });

  it('fails when only the SQL of a migration drifts from the schema', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'certlab-migration-sql-'));
    workDirs.push(workDir);
    const folder = join(workDir, 'migrations');
    await cp(migrationsFolder, folder, { recursive: true });
    const sqlFile = join(folder, '0000_auth_schema.sql');
    const sql = await readFile(sqlFile, 'utf8');
    const index =
      'CREATE INDEX "verification_identifier_idx" ON "verification" USING btree ("identifier");';
    expect(sql).toContain(index);
    await writeFile(sqlFile, sql.replace(index, 'SELECT 1;'));

    expect(await pendingStatements(folder)).toEqual([
      expect.stringContaining('"verification_identifier_idx"'),
    ]);
  });
});
