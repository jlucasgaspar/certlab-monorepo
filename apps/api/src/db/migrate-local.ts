// Applies the versioned migrations to a local PostgreSQL, for running the API with auth on a
// developer machine. Only a loopback host is accepted, so it can never reach a shared database:
//
//   DATABASE_URL=postgres://postgres@127.0.0.1:54318/postgres pnpm --filter @certlab/api db:migrate:local
//
// Stage is migrated only by the `Stage Terraform` workflow (db:migrate:stage).

import { join } from 'node:path';

import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';

import { SettingError } from '../auth/settings';
import { databaseConnection } from './runtime-database';

const loopbackHosts = new Set(['localhost', '127.0.0.1', '::1']);

async function main() {
  const url = process.env.DATABASE_URL;
  if (url === undefined || url === '') throw new SettingError('DATABASE_URL', 'missing');
  const config = databaseConnection(url, 'DATABASE_URL');
  if (!loopbackHosts.has(config.host ?? '')) throw new SettingError('DATABASE_URL', 'invalid');

  const pool = new pg.Pool({ ...config, max: 1 });
  try {
    await migrate(drizzle({ client: pool }), {
      migrationsFolder: join(import.meta.dirname, '..', '..', 'migrations'),
    });
    process.stdout.write('Local migrations applied.\n');
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `Local migration failed: ${error instanceof SettingError ? error.message : 'check the local database.'}\n`,
  );
  process.exitCode = 1;
});
