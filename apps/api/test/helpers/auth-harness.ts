import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

import { createApp } from '../../src/app';
import { createAuth } from '../../src/auth/auth';
import * as authSchema from '../../src/auth/schema';
import type { AuthSettings } from '../../src/auth/settings';
import type { RuntimeDatabase } from '../../src/db/runtime-database';
import type { Logger } from '../../src/observability/logger';
import type { TestDatabase } from './test-database';

// Builds the real app with Better Auth on a disposable PostgreSQL, through the same driver and
// transactional adapter as the runtime. Every value here is a test value: no stage origin, host,
// secret or credential.

export const testSettings: AuthSettings = {
  baseURL: 'https://api.certlab.test',
  trustedOrigins: ['https://web.certlab.test'],
  cookiePrefix: 'certlab-test',
  secureCookies: true,
};

export const trustedOrigin = 'https://web.certlab.test';
export const untrustedOrigin = 'https://evil.certlab.test';

/** Test secrets of 43 characters, random per run. Never a value of an environment. */
export const testSecret = randomBytes(32).toString('base64url');
export const rotatedSecret = randomBytes(32).toString('base64url');

export const sessionCookieName = '__Secure-certlab-test.session_token';

export async function migrateTestDatabase(database: TestDatabase) {
  await migrate(drizzle({ client: database.pool }), {
    migrationsFolder: join(import.meta.dirname, '..', '..', 'migrations'),
  });
}

export function runtimeDatabaseOf(database: TestDatabase): RuntimeDatabase {
  return { pool: database.pool, db: drizzle({ client: database.pool, schema: authSchema }) };
}

export interface HarnessOptions {
  logger: Logger;
  secret?: string;
  transaction?: boolean;
}

export function createAuthApp(database: TestDatabase, options: HarnessOptions) {
  const auth = createAuth({
    settings: testSettings,
    secret: options.secret ?? testSecret,
    database: runtimeDatabaseOf(database),
    logger: options.logger,
    ...(options.transaction === undefined ? {} : { transaction: options.transaction }),
  });
  const app = createApp({
    logger: options.logger,
    auth: { trustedOrigins: testSettings.trustedOrigins, handler: auth.handler },
  });
  return { auth, app };
}

export interface CallOptions {
  body?: unknown;
  cookie?: string;
  origin?: string;
  invite?: string;
  headers?: Record<string, string>;
}

/** One request to the app, on the test API origin. */
export async function call(
  app: ReturnType<typeof createApp>,
  method: string,
  path: string,
  { body, cookie, origin = trustedOrigin, invite, headers = {} }: CallOptions = {},
) {
  return await app.request(`${testSettings.baseURL}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(cookie === undefined ? {} : { Cookie: cookie }),
      ...(origin === '' ? {} : { Origin: origin }),
      ...(invite === undefined ? {} : { 'X-Certlab-Invite': invite }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** The `name=value` pair of the session cookie that a response sets, for the next request. */
export function sessionCookie(response: Response): string | undefined {
  const header = response.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${sessionCookieName}=`));
  return header?.split(';')[0];
}

/** The value, or a failed test when it is missing. */
export function defined<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`Expected ${what}.`);
  return value;
}
