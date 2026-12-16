import { randomBytes } from 'node:crypto';

import pg from 'pg';

/**
 * Connection URL of a disposable local PostgreSQL that the database tests may
 * create and drop databases in. Unset, the database tests are skipped.
 */
export const testDatabaseUrl = process.env.CERTLAB_TEST_DATABASE_URL;

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

export interface TestDatabase {
  pool: pg.Pool;
  drop: () => Promise<void>;
}

/**
 * Creates an empty database on the server of CERTLAB_TEST_DATABASE_URL and
 * returns a pool on it. Only a loopback host is accepted, so the tests can
 * never reach a shared database.
 */
export async function createTestDatabase(): Promise<TestDatabase> {
  if (testDatabaseUrl === undefined) throw new Error('CERTLAB_TEST_DATABASE_URL is not set.');
  const serverUrl = testDatabaseUrl;
  const url = new URL(serverUrl);
  if (!loopbackHosts.has(url.hostname)) {
    throw new Error('CERTLAB_TEST_DATABASE_URL must point to a local PostgreSQL (loopback host).');
  }

  const name = `certlab_test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: serverUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }

  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 2 });

  return {
    pool,
    drop: async () => {
      await pool.end();
      const cleanup = new pg.Client({ connectionString: serverUrl });
      await cleanup.connect();
      try {
        await cleanup.query(`DROP DATABASE ${name} WITH (FORCE)`);
      } finally {
        await cleanup.end();
      }
    },
  };
}
