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
  /** Name of the database, on the server of CERTLAB_TEST_DATABASE_URL. */
  name: string;
  pool: pg.Pool;
  drop: () => Promise<void>;
}

export interface ColumnRow {
  table_name: string;
  column_name: string;
  data_type: string;
  /** The type with its modifiers, such as `timestamp(0) without time zone`. */
  full_type: string;
  is_nullable: 'YES' | 'NO';
  column_default: string | null;
  /** `ALWAYS` for a generated column, which rejects writes; otherwise `NEVER`. */
  is_generated: 'ALWAYS' | 'NEVER';
  /** Effective collation, `-` for a type without one. */
  collation: string;
}

/**
 * Catalog fingerprint of the public schema: tables (persistence, RLS), columns, constraints,
 * indexes, user triggers and rules.
 */
export async function catalogFingerprint(pool: pg.Pool) {
  const query = async <Row extends pg.QueryResultRow>(text: string) =>
    (await pool.query<Row>(text)).rows;
  return {
    // relpersistence: 'p' permanent, 'u' UNLOGGED (lost after a crash).
    tables: await query<{
      table_name: string;
      relpersistence: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `SELECT relname AS table_name, relpersistence, relrowsecurity, relforcerowsecurity
         FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
        ORDER BY 1`,
    ),
    columns: await query<ColumnRow>(
      `SELECT c.table_name, c.column_name, c.data_type,
              format_type(a.atttypid, a.atttypmod) AS full_type, c.is_nullable, c.column_default,
              c.is_generated, a.attcollation::regcollation::text AS collation
         FROM information_schema.columns c
         JOIN pg_attribute a
           ON a.attrelid = format('%I.%I', c.table_schema, c.table_name)::regclass
          AND a.attname = c.column_name
        WHERE c.table_schema = 'public'
        ORDER BY c.table_name, c.column_name`,
    ),
    constraints: await query<{ table_name: string; conname: string; definition: string }>(
      `SELECT conrelid::regclass::text AS table_name, conname, pg_get_constraintdef(oid) AS definition
         FROM pg_constraint
        -- PostgreSQL 18 also lists NOT NULL here (contype 'n'); the columns cover it.
        WHERE connamespace = 'public'::regnamespace AND contype <> 'n'
        ORDER BY 1, 2`,
    ),
    indexes: await query<{ tablename: string; indexname: string; indexdef: string }>(
      `SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'
        ORDER BY 1, 2`,
    ),
    triggers: await query<{ table_name: string; tgname: string; definition: string }>(
      `SELECT tgrelid::regclass::text AS table_name, tgname, pg_get_triggerdef(oid) AS definition
         FROM pg_trigger
        -- Internal triggers implement the foreign keys, which the constraints cover.
        WHERE NOT tgisinternal
          AND tgrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'public'::regnamespace)
        ORDER BY 1, 2`,
    ),
    rules: await query<{ tablename: string; rulename: string; definition: string }>(
      `SELECT tablename, rulename, definition FROM pg_rules WHERE schemaname = 'public'
        ORDER BY 1, 2`,
    ),
  };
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
    name,
    pool,
    drop: async () => {
      await pool.end();
      await onServer(`DROP DATABASE ${name} WITH (FORCE)`);
    },
  };
}
