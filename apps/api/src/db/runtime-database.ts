import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';

import * as authSchema from '../auth/schema';
import { SettingError } from '../auth/settings';

// The runtime database of the API (docs/auth-contract.md, "Database transactions"): node-postgres
// with a pg pool, the driver with interactive transactions that the transactional Drizzle adapter
// needs. The tests use the same driver against a disposable PostgreSQL.

const loopbackHosts = new Set(['localhost', '127.0.0.1', '::1']);

/** Whether a host of a pg config (as `databaseConnection` returns it) is the local machine. */
export function isLoopbackHost(host: string | undefined): boolean {
  return loopbackHosts.has(host ?? '');
}
/** The only query parameters a URL may carry, each at most once. */
const allowedParameters = new Set(['sslmode', 'channel_binding']);

/**
 * Turns a connection URL into an explicit pg config, so no option of the query string (such as a
 * host) reaches the driver. TLS with certificate checks is required unless the host is loopback.
 * A refusal names the setting that holds the URL, never a part of it.
 */
export function databaseConnection(value: string, setting: string): pg.PoolConfig {
  const invalid = () => new SettingError(setting, 'invalid');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid();
  }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  const host = hostname === '[::1]' ? '::1' : hostname;
  const database = decodeURIComponent(url.pathname.slice(1));
  const names = [...url.searchParams.keys()];
  const sslmode = url.searchParams.get('sslmode');
  const channelBinding = url.searchParams.get('channel_binding');
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    hostname === '' ||
    hostname.includes(',') ||
    url.username === '' ||
    database === '' ||
    database.includes('/') ||
    url.hash !== '' ||
    names.some((name) => !allowedParameters.has(name)) ||
    new Set(names).size !== names.length ||
    (!isLoopbackHost(host) && !['require', 'verify-full'].includes(sslmode ?? '')) ||
    (channelBinding !== null && channelBinding !== 'require')
  ) {
    throw invalid();
  }
  const password = decodeURIComponent(url.password);

  return {
    host,
    port: url.port === '' ? 5432 : Number(url.port),
    user: decodeURIComponent(url.username),
    password: password === '' ? undefined : password,
    database,
    ssl: sslmode === null ? false : { rejectUnauthorized: true },
    enableChannelBinding: channelBinding === 'require',
  };
}

export interface RuntimeDatabase {
  pool: pg.Pool;
  db: NodePgDatabase<typeof authSchema>;
}

/** The Drizzle client of the runtime on a pool; the tests use it on a disposable database. */
export function runtimeDatabaseOn(pool: pg.Pool): RuntimeDatabase {
  return { pool, db: drizzle({ client: pool, schema: authSchema }) };
}

/**
 * A pool and its Drizzle client. A Lambda execution environment serves one request at a time, so a
 * small pool is enough; connections are reused across warm invocations.
 */
export function createRuntimeDatabase(config: pg.PoolConfig): RuntimeDatabase {
  const pool = new pg.Pool({ max: 2, idleTimeoutMillis: 30_000, ...config });
  // An idle connection that the server closes is reported here; without a listener the process
  // would crash with the text of the driver. The next query opens a new connection.
  pool.on('error', () => undefined);
  return runtimeDatabaseOn(pool);
}
