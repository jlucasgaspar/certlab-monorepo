import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';

import * as authSchema from '../../modules/auth/persistence/schema';
import { SettingError } from '../../modules/auth/settings';
import { requireChannelBinding } from './migration-url';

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
  // A malformed percent-encoding is refused like any other invalid URL, without its value.
  const decode = (part: string) => {
    try {
      return decodeURIComponent(part);
    } catch {
      throw invalid();
    }
  };
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  const host = hostname === '[::1]' ? '::1' : hostname;
  const database = decode(url.pathname.slice(1));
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
  const password = decode(url.password);

  return {
    host,
    port: url.port === '' ? 5432 : Number(url.port),
    user: decode(url.username),
    password: password === '' ? undefined : password,
    database,
    // Without sslmode or with `disable`, only a loopback host gets here: no TLS.
    ssl: sslmode === null || sslmode === 'disable' ? false : { rejectUnauthorized: true },
    enableChannelBinding: channelBinding === 'require',
  };
}

/** A connection that `channel_binding=require` refused: the server did not complete SCRAM-SHA-256-PLUS. */
export class ChannelBindingRequiredError extends Error {
  override name = 'ChannelBindingRequiredError';

  constructor() {
    super(
      'The server did not authenticate with channel binding (SCRAM-SHA-256-PLUS), which channel_binding=require of the database URL requires.',
    );
  }
}

type ConnectCallback = ((err: Error) => void) | ((err: null, client: pg.Client) => void);

/**
 * A pg client for a URL with `channel_binding=require`. pg 8 only prefers channel binding, so the
 * rule of the migrator applies (`requireChannelBinding`): a fallback fails before the password
 * leaves the client, and a connection is handed out only after a completed SCRAM-SHA-256-PLUS
 * exchange; any other is closed. Works for `connect()` and for the callback form that pg.Pool uses.
 */
export class ChannelBoundClient extends pg.Client {
  readonly #bound: () => boolean;

  constructor(config?: pg.ClientConfig) {
    super(config);
    this.#bound = requireChannelBinding(this, () => new ChannelBindingRequiredError());
  }

  override connect(): Promise<pg.Client>;
  override connect(callback: ConnectCallback): void;
  override connect(callback?: ConnectCallback): Promise<pg.Client> | undefined {
    const connected = this.#connectBound();
    if (callback === undefined) return connected;
    connected.then(
      (client) => {
        (callback as (err: null, client: pg.Client) => void)(null, client);
      },
      (error: unknown) => {
        (callback as (err: Error) => void)(error as Error);
      },
    );
    return undefined;
  }

  async #connectBound(): Promise<pg.Client> {
    try {
      await super.connect();
    } catch (error) {
      await this.end().catch(() => undefined);
      throw error;
    }
    if (!this.#bound()) {
      await this.end().catch(() => undefined);
      throw new ChannelBindingRequiredError();
    }
    return this;
  }
}

/** A client for one command, such as the invite command, with the channel binding rule above. */
export function createDatabaseClient(config: pg.ClientConfig): pg.Client {
  return config.enableChannelBinding === true
    ? new ChannelBoundClient(config)
    : new pg.Client(config);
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
  const pool = new pg.Pool({
    max: 2,
    idleTimeoutMillis: 30_000,
    ...config,
    ...(config.enableChannelBinding === true ? { Client: ChannelBoundClient } : {}),
  });
  // An idle connection that the server closes is reported here; without a listener the process
  // would crash with the text of the driver. The next query opens a new connection.
  pool.on('error', () => undefined);
  return runtimeDatabaseOn(pool);
}
