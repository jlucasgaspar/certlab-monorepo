import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { vi } from 'vitest';

import { createApp } from '../../src/app';
import { inviteHeader } from '../../src/modules/auth/rules/admission';
import { createAuth } from '../../src/modules/auth/better-auth/auth';
import { clientIpHeader } from '../../src/modules/auth/http/routes';
import { createAuthMount } from '../../src/modules/auth/runtime';
import type { SessionReader } from '../../src/modules/auth/http/require-session';
import type { AuthSettings } from '../../src/modules/auth/settings';
import type { SocialCredentials } from '../../src/modules/auth/better-auth/social-providers';
import { runtimeDatabaseOn } from '../../src/infrastructure/db/runtime-database';
import { createMemoryTransport, type EmailMessage } from '../../src/infrastructure/email/transport';
import type { Logger } from '../../src/infrastructure/observability/logger';
import type { TestDatabase } from './test-database';

// Builds the real app with Better Auth on a disposable PostgreSQL, through the same driver and
// transactional adapter as the runtime. Every value here is a test value: no stage origin, host,
// secret or credential.

export const testSettings: AuthSettings = {
  baseURL: 'https://api.certlab.test',
  trustedOrigins: ['https://web.certlab.test'],
  cookiePrefix: 'certlab-test',
  secureCookies: true,
  requireInvite: true,
};

export const trustedOrigin = defined(testSettings.trustedOrigins[0], 'a trusted origin');
export const untrustedOrigin = 'https://evil.certlab.test';

/** Test secrets of 43 characters, random per run. Never a value of an environment. */
export const testSecret = randomBytes(32).toString('base64url');
export const rotatedSecret = randomBytes(32).toString('base64url');

/** Test OAuth credentials: placeholders that only the simulated providers of the tests accept. */
export const testSocialCredentials: SocialCredentials = {
  google: { clientId: 'test-google-client-id', clientSecret: 'sentinel-google-client-secret' },
  github: { clientId: 'test-github-client-id', clientSecret: 'sentinel-github-client-secret' },
};

export const sessionCookieName = '__Secure-certlab-test.session_token';

/**
 * A session reader that a stand-in mount uses: `userId` is the session, `undefined` none, and
 * `headers` the `Set-Cookie` headers of the read.
 */
export function stubSession(userId?: string, headers = new Headers()) {
  return {
    readSession: vi.fn<SessionReader>(() => Promise.resolve({ userId, headers })),
    sessionCookieName,
  };
}

export async function migrateTestDatabase(database: TestDatabase) {
  await migrate(drizzle({ client: database.pool }), {
    migrationsFolder: join(import.meta.dirname, '..', '..', 'migrations'),
  });
}

export interface HarnessOptions {
  logger: Logger;
  secret?: string;
  transaction?: boolean;
  /** `AUTH_REQUIRE_INVITE`; `true` unless a test turns invites off. */
  requireInvite?: boolean;
}

/** The app on the database, with a memory transport whose `sent` holds every email. */
export function createAuthApp(database: TestDatabase, options: HarnessOptions) {
  const email = createMemoryTransport();
  const settings = { ...testSettings, requireInvite: options.requireInvite ?? true };
  const auth = createAuth({
    settings,
    secret: options.secret ?? testSecret,
    database: runtimeDatabaseOn(database.pool),
    logger: options.logger,
    socialCredentials: testSocialCredentials,
    email,
    ...(options.transaction === undefined ? {} : { transaction: options.transaction }),
  });
  const app = createApp({
    logger: options.logger,
    auth: createAuthMount(auth, testSettings),
  });
  return { auth, app, email };
}

let lastClientIp = 0;

/**
 * A client IP that no other call of this test file has used, from the private range `10.0.0.0/8`.
 * Each test database belongs to one file, so rate-limit counters never collide across tests.
 */
export function uniqueClientIp(): string {
  lastClientIp += 1;
  const n = lastClientIp;
  return `10.${String((n >> 16) & 255)}.${String((n >> 8) & 255)}.${String(n & 255)}`;
}

export interface CallOptions {
  body?: unknown;
  cookie?: string;
  origin?: string;
  invite?: string;
  /**
   * The trusted client IP that the entry point would set (docs/auth-contract.md, "Rate limits").
   * Defaults to a new one per call, so a test counts only the requests it sends with an explicit
   * IP; `null` sends none.
   */
  ip?: string | null;
  headers?: Record<string, string>;
}

/** One request to the app, on the test API origin. */
export async function call(
  app: ReturnType<typeof createApp>,
  method: string,
  path: string,
  {
    body,
    cookie,
    origin = trustedOrigin,
    invite,
    ip = uniqueClientIp(),
    headers = {},
  }: CallOptions = {},
) {
  return await app.request(`${testSettings.baseURL}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(cookie === undefined ? {} : { Cookie: cookie }),
      ...(origin === '' ? {} : { Origin: origin }),
      ...(invite === undefined ? {} : { [inviteHeader]: invite }),
      ...(ip === null ? {} : { [clientIpHeader]: ip }),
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

/**
 * Whether the headers set the session cache cookie (D4: no cookie cache), by name and whatever its
 * value: whole (`<prefix>.session_data`) or split in parts (`<prefix>.session_data.0`, ...).
 */
export function setsCacheCookie(headers: Headers): boolean {
  return headers
    .getSetCookie()
    .some((value) => /(?:^|\.)session_data(?:\.\d+)?$/.test(value.split('=')[0]?.trim() ?? ''));
}

/**
 * The confirmation link of the last email sent to `to` (LAB-74), as a path under the test API
 * origin for `call`.
 */
export function confirmationPathOf(sent: readonly EmailMessage[], to: string): string {
  const message = defined(
    sent.findLast((each) => each.to === to),
    `an email to ${to}`,
  );
  const link = defined(
    /https:\/\/\S+\/verify-email\?\S+/.exec(message.text)?.[0],
    'a confirmation link',
  );
  return link.slice(testSettings.baseURL.length);
}

/**
 * A password sign-up as a person completes it (docs/auth-contract.md, "Email verification"): sign
 * up, follow the confirmation link, then sign in. Returns the session cookie of the sign-in.
 */
export async function signUpConfirmed(
  harness: { app: ReturnType<typeof createApp>; email: { sent: readonly EmailMessage[] } },
  body: { name: string; email: string; password: string },
  options: { invite?: string } = {},
): Promise<string> {
  const signUp = await call(harness.app, 'POST', '/auth/sign-up/email', { body, ...options });
  if (signUp.status !== 200) throw new Error(`Sign-up answered ${String(signUp.status)}.`);
  const confirmed = await call(
    harness.app,
    'GET',
    confirmationPathOf(harness.email.sent, body.email),
  );
  if (confirmed.status !== 302)
    throw new Error(`Confirmation answered ${String(confirmed.status)}.`);
  const signIn = await call(harness.app, 'POST', '/auth/sign-in/email', {
    body: { email: body.email, password: body.password },
  });
  if (signIn.status !== 200) throw new Error(`Sign-in answered ${String(signIn.status)}.`);
  return defined(sessionCookie(signIn), 'a session cookie');
}
