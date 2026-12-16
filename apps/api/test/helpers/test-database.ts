import { randomBytes } from 'node:crypto';

import pg from 'pg';

/**
 * Connection URL of a disposable local PostgreSQL that the database tests may
 * create and drop databases in.
 */
const testDatabaseUrl = process.env.CERTLAB_TEST_DATABASE_URL;

/**
 * The database tests run when CERTLAB_TEST_DATABASE_URL is set. In CI they
 * always run, so a missing URL fails them instead of skipping them.
 */
export const runDatabaseTests = testDatabaseUrl !== undefined || process.env.CI === 'true';

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

export interface TestDatabase {
  pool: pg.Pool;
  drop: () => Promise<void>;
}

/**
 * Reads CERTLAB_TEST_DATABASE_URL into an explicit connection config. Only
 * postgres://user[:password]@<loopback>[:port]/database is accepted, with no
 * query string: pg would read connection options from it that can change the
 * destination (such as host), so none reaches pg.
 */
export function parseTestDatabaseUrl(value: string): pg.ClientConfig {
  const url = new URL(value);
  const database = decodeURIComponent(url.pathname.slice(1));
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !loopbackHosts.has(url.hostname) ||
    url.username === '' ||
    url.search !== '' ||
    url.hash !== '' ||
    database === '' ||
    database.includes('/')
  ) {
    throw new Error(
      'CERTLAB_TEST_DATABASE_URL must be postgres://user[:password]@<loopback host>[:port]/database, with no query string.',
    );
  }
  return {
    host: url.hostname === '[::1]' ? '::1' : url.hostname,
    port: url.port === '' ? 5432 : Number(url.port),
    user: decodeURIComponent(url.username),
    password: url.password === '' ? undefined : decodeURIComponent(url.password),
    database,
  };
}

/**
 * Creates an empty database on the server of CERTLAB_TEST_DATABASE_URL and
 * returns a pool on it. Only a loopback host is accepted, so the tests can
 * never reach a shared database.
 */
export async function createTestDatabase(): Promise<TestDatabase> {
  if (testDatabaseUrl === undefined) throw new Error('CERTLAB_TEST_DATABASE_URL is not set.');
  const server = parseTestDatabaseUrl(testDatabaseUrl);

  /** Runs one statement on the server database, outside the test database. */
  const onServer = async (sql: string) => {
    const client = new pg.Client(server);
    await client.connect();
    try {
      await client.query(sql);
    } finally {
      await client.end();
    }
  };

  const name = `certlab_test_${randomBytes(6).toString('hex')}`;
  await onServer(`CREATE DATABASE ${name}`);

  const pool = new pg.Pool({ ...server, database: name, max: 2 });

  return {
    pool,
    drop: async () => {
      await pool.end();
      await onServer(`DROP DATABASE ${name} WITH (FORCE)`);
    },
  };
}
