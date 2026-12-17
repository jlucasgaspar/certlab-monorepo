import type pg from 'pg';

import { MigrationStepError } from './stage-migration';

// Turns the migration URL into the exact connection that the step opens (LAB-53). The driver gets an
// explicit config built from the checked fields, never the URL: a URL can carry options that pg reads
// with another precedence (such as a host in the query string) and that would change the destination
// or the TLS mode.

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
/** The only query parameters a URL may carry, each at most once. */
const allowedParameters = new Set(['sslmode', 'channel_binding']);

/**
 * The data of a workflow command, escaped as the GitHub Actions toolkit does, so the runner reads back
 * the exact value (a password can hold `%`).
 */
export const escapeCommandData = (value: string) =>
  value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');

export interface MigrationConnection {
  config: pg.ClientConfig;
  /** Values to mask in a public log: the host, its first label (the endpoint ID on Neon), the password. */
  secrets: string[];
}

/**
 * Checks the URL before any connection: a postgres:// URL with one host, a user and a database, TLS
 * with certificate checks unless the host is loopback, the direct endpoint and no other option.
 */
export function migrationConnection(value: string | undefined): MigrationConnection {
  if (value === undefined || value === '') {
    throw new MigrationStepError('CERTLAB_MIGRATION_DATABASE_URL is not set.');
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new MigrationStepError('CERTLAB_MIGRATION_DATABASE_URL is not a valid URL.');
  }
  // A postgres:// URL keeps the case of its host, and DNS ignores case and a final dot: compare the
  // normalized name, so no spelling of the pooled host passes the checks below.
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  const endpoint = hostname.split('.')[0] ?? '';
  const password = decodeURIComponent(url.password);
  const secrets = [
    ...new Set([url.hostname, hostname, endpoint, endpoint.replace(/-pooler$/, ''), password]),
  ].filter((secret) => secret !== '');
  // The refusals below print fixed messages, never a part of the URL.
  const refuse = (message: string) => new MigrationStepError(message);

  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw refuse('The migration URL must be a postgres:// URL.');
  }
  const database = decodeURIComponent(url.pathname.slice(1));
  if (
    hostname === '' ||
    hostname.includes(',') ||
    url.username === '' ||
    database === '' ||
    database.includes('/') ||
    url.hash !== ''
  ) {
    throw refuse('The migration URL must name one host, a user and a database, and nothing else.');
  }
  const names = [...url.searchParams.keys()];
  if (names.some((name) => !allowedParameters.has(name)) || new Set(names).size !== names.length) {
    throw refuse('The migration URL may only carry sslmode and channel_binding, each once.');
  }
  const local = loopbackHosts.has(hostname);
  const sslmode = url.searchParams.get('sslmode');
  if (!local && (sslmode === null || !['require', 'verify-full'].includes(sslmode))) {
    throw refuse('The migration URL must require TLS (sslmode=require).');
  }
  const channelBinding = url.searchParams.get('channel_binding');
  if (channelBinding !== null && channelBinding !== 'require') {
    throw refuse('The migration URL may only set channel_binding=require.');
  }
  if (endpoint.endsWith('-pooler')) {
    throw refuse(
      'The migration URL must use the direct endpoint: the lock and the transaction need a session.',
    );
  }

  return {
    config: {
      host: hostname === '[::1]' ? '::1' : hostname,
      port: url.port === '' ? 5432 : Number(url.port),
      user: decodeURIComponent(url.username),
      password: password === '' ? undefined : password,
      database,
      // sslmode=require and verify-full both check the certificate and the host name, as pg 8 does
      // for require today (and pg 9 will not).
      ssl: sslmode === null ? false : { rejectUnauthorized: true },
      enableChannelBinding: channelBinding === 'require',
      application_name: 'certlab-stage-migration',
    },
    secrets,
  };
}

/** The pg 8.23.1 handlers of the authentication requests of the server (apps/api/package.json pins pg). */
interface AuthenticationHandlers {
  connection: { emit(event: 'error', error: Error): boolean };
  /** The SCRAM exchange in progress; pg clears it only when the signature of the server checks out. */
  saslSession: { mechanism: string } | null;
  _handleAuthSASL(message: { mechanisms: string[] }): void;
  _handleAuthSASLFinal(message: unknown): void;
  _handleAuthCleartextPassword(message: unknown): void;
  _handleAuthMD5Password(message: unknown): void;
}

const plus = 'SCRAM-SHA-256-PLUS';
const unboundMessage =
  'The server did not authenticate with channel binding (SCRAM-SHA-256-PLUS), which channel_binding=require of the migration URL requires.';

/**
 * Makes client refuse any authentication but a completed SCRAM-SHA-256-PLUS exchange, before it
 * connects. pg 8 only prefers channel binding: it falls back to plain SCRAM-SHA-256, a password method
 * or no authentication, and it accepts AuthenticationOk without the final SCRAM message. As libpq
 * does, a fallback fails before the password leaves the client. Returns whether the server completed
 * the exchange with channel binding, its signature verified, which the caller checks after connect.
 * `unbound` builds the error of a refusal; the runtime database passes its own.
 */
export function requireChannelBinding(
  client: pg.Client,
  unbound: () => Error = () => new MigrationStepError(unboundMessage),
): () => boolean {
  const handlers = client as unknown as AuthenticationHandlers;
  const refuse = () => handlers.connection.emit('error', unbound());
  const startSasl = handlers._handleAuthSASL.bind(client);
  const finishSasl = handlers._handleAuthSASLFinal.bind(client);
  // An object, so the check after connect reads what the handler set.
  const channel = { bound: false };
  handlers._handleAuthSASL = (message) => {
    if (!message.mechanisms.includes(plus)) {
      refuse();
      return;
    }
    startSasl(message);
  };
  handlers._handleAuthSASLFinal = (message) => {
    const session = handlers.saslSession;
    finishSasl(message);
    channel.bound = session?.mechanism === plus && handlers.saslSession === null;
  };
  handlers._handleAuthCleartextPassword = refuse;
  handlers._handleAuthMD5Password = refuse;
  return () => channel.bound;
}

/**
 * Connects client. With channel_binding=require, the session is used only after the server completed
 * SCRAM-SHA-256-PLUS (requireChannelBinding); any other session is closed.
 */
export async function connectMigrationClient(client: pg.Client, channelBinding: boolean) {
  if (!channelBinding) {
    await client.connect();
    return;
  }
  const bound = requireChannelBinding(client);
  try {
    await client.connect();
  } catch (error) {
    await client.end().catch(() => undefined);
    throw error;
  }
  if (!bound()) {
    await client.end().catch(() => undefined);
    throw new MigrationStepError(unboundMessage);
  }
}
