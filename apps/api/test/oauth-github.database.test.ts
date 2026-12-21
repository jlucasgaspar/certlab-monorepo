import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { issueInvite } from '../src/auth/invites';
import {
  call,
  createAuthApp,
  defined,
  migrateTestDatabase,
  sessionCookie,
} from './helpers/auth-harness';
import { captureLogs } from './helpers/log-capture';
import {
  providerCallback,
  redirectOf,
  simulateProviders,
  startSocialSignIn,
  testErrorURL,
  type ProviderProfile,
} from './helpers/oauth-provider';
import { createTestDatabase, runDatabaseTests, type TestDatabase } from './helpers/test-database';

// The GitHub email cases of docs/auth-contract.md ("OAuth providers"). GitHub keeps most addresses
// private: the API reads the primary address and its verified flag from `GET /user/emails`, which
// the `user:email` scope allows. The shared OAuth cases run for GitHub in oauth.database.test.ts.

let database: TestDatabase;

async function users(email: string) {
  const { rows } = await database.pool.query<{ n: string }>(
    'SELECT count(*) AS n FROM "user" WHERE email = $1',
    [email],
  );
  return Number(rows[0]?.n);
}

async function inviteConsumed(email: string) {
  const { rows } = await database.pool.query<{ consumed: boolean }>(
    'SELECT consumed_at IS NOT NULL AS consumed FROM stage_invite WHERE email = $1',
    [email],
  );
  return rows.map((row) => row.consumed);
}

let lastAccount = 0;

describe.skipIf(!runDatabaseTests)('GitHub sign-in and its email', () => {
  let app: ReturnType<typeof createAuthApp>['app'];
  let providers: ReturnType<typeof simulateProviders>;

  beforeAll(async () => {
    database = await createTestDatabase();
    await migrateTestDatabase(database);
  });

  afterAll(async () => {
    await database.drop();
  });

  beforeEach(() => {
    ({ app } = createAuthApp(database, { logger: captureLogs().logger }));
    providers = simulateProviders();
  });

  afterEach(() => {
    providers.restore();
  });

  /** A first GitHub sign-in with a valid invite for `email`. */
  async function firstSignIn(email: string, github: NonNullable<ProviderProfile['github']>) {
    lastAccount += 1;
    const { token } = await issueInvite(database.pool, email);
    const flow = await startSocialSignIn(app, 'github', { invite: token });
    // `emailVerified` feeds only the default address list; `github` replaces it.
    const who = { id: String(lastAccount), email, emailVerified: true, github };
    return await providerCallback(app, 'github', flow, { code: providers.issueCode(who) });
  }

  it('asks GitHub for the user:email scope only', async () => {
    const flow = await startSocialSignIn(app, 'github');

    const authorizationURL = defined(flow.authorizationURL, 'an authorization URL');
    expect(`${authorizationURL.origin}${authorizationURL.pathname}`).toBe(
      'https://github.com/login/oauth/authorize',
    );
    expect(authorizationURL.searchParams.get('scope')).toBe('user:email');
  });

  it.each([
    ['private (the default)', {}],
    ['public', { publicEmail: true }],
  ])('creates the account from a verified %s address', async (_case, github) => {
    const email = `gh-${String(lastAccount + 1)}@example.test`;

    const response = await firstSignIn(email, github);

    expect(response.headers.get('Location')).not.toContain('error=');
    const cookie = defined(sessionCookie(response), 'a session cookie');
    const session = await call(app, 'GET', '/auth/get-session', { cookie });
    expect(await session.json()).toMatchObject({ user: { email, emailVerified: true } });
    expect(await inviteConsumed(email)).toEqual([true]);
  });

  it('uses the primary address when the account has several', async () => {
    const email = 'gh-primary@example.test';

    const response = await firstSignIn(email, {
      emails: [
        { email: 'gh-secondary@example.test', primary: false, verified: true },
        { email, primary: true, verified: true },
      ],
    });

    expect(sessionCookie(response)).toBeDefined();
    expect(await users(email)).toBe(1);
    expect(await users('gh-secondary@example.test')).toBe(0);
  });

  it.each([
    ['the address list is unavailable', 'unavailable' as const],
    ['the account has no address', []],
  ])('answers email_not_found when %s and no address is public', async (_case, emails) => {
    const email = `gh-none-${String(lastAccount + 1)}@example.test`;

    const response = await firstSignIn(email, { emails });

    expect(redirectOf(response)).toEqual({ target: testErrorURL, error: 'email_not_found' });
    expect(sessionCookie(response)).toBeUndefined();
    expect(await users(email)).toBe(0);
    expect(await inviteConsumed(email)).toEqual([false]);
  });

  it.each([
    [
      'the primary address is not verified',
      (email: string) => ({ emails: [{ email, primary: true, verified: false }] }),
    ],
    [
      'only the public address is known, with no verified flag',
      () => ({ publicEmail: true, emails: 'unavailable' as const }),
    ],
  ])('refuses the sign-up when %s', async (_case, githubFor) => {
    const email = `gh-unverified-${String(lastAccount + 1)}@example.test`;

    const response = await firstSignIn(email, githubFor(email));

    expect(redirectOf(response)).toEqual({ target: testErrorURL, error: 'SIGN_UP_NOT_ALLOWED' });
    expect(await users(email)).toBe(0);
    expect(await inviteConsumed(email)).toEqual([false]);
  });
});
