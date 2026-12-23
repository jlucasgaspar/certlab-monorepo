import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { hashInviteToken } from '../src/modules/auth/rules/admission';
import { issueInvite } from '../src/modules/auth/services/invites';
import { socialProviderIds } from '../src/modules/auth/better-auth/social-providers';
import {
  call,
  createAuthApp,
  defined,
  migrateTestDatabase,
  sessionCookie,
  testSocialCredentials,
  trustedOrigin,
  untrustedOrigin,
  signUpConfirmed,
} from './helpers/auth-harness';
import { withConsumptionBarrier } from './helpers/consumption-barrier';
import { captureLogs } from './helpers/log-capture';
import {
  callbackURLOf,
  providerCallback,
  redirectOf,
  simulateProviders,
  startSocialSignIn,
  testAccessToken,
  testErrorURL,
  type ProviderProfile,
} from './helpers/oauth-provider';
import { createTestDatabase, runDatabaseTests, type TestDatabase } from './helpers/test-database';

// OAuth sign-in on a disposable PostgreSQL 18 with simulated providers (docs/auth-contract.md,
// "OAuth providers", "OAuth account linking" and "Admission in stage"). Every provider of the route
// matrix runs the same cases: the admission, the linking rule and the error destinations are shared.
// Cases that only one provider has, such as the GitHub email, run in its own block.
// Runs when CERTLAB_TEST_DATABASE_URL is set, and always in CI.

const password = 'sentinel-password-7f3a9c';

let database: TestDatabase;

async function countWhere(sql: string, values: unknown[]) {
  const { rows } = await database.pool.query<{ n: string }>(sql, values);
  return Number(rows[0]?.n);
}

const users = (email: string) =>
  countWhere('SELECT count(*) AS n FROM "user" WHERE email = $1', [email]);

/** The provider ids of the accounts of the user with this email. */
async function accountsOf(email: string) {
  const { rows } = await database.pool.query<{ provider_id: string }>(
    `SELECT a.provider_id FROM account a JOIN "user" u ON u.id = a.user_id WHERE u.email = $1
      ORDER BY 1`,
    [email],
  );
  return rows.map((row) => row.provider_id);
}

async function inviteConsumed(email: string) {
  const { rows } = await database.pool.query<{ consumed: boolean }>(
    'SELECT consumed_at IS NOT NULL AS consumed FROM stage_invite WHERE email = $1',
    [email],
  );
  return rows.map((row) => row.consumed);
}

let lastAccount = 0;
/** A provider account that no other test used. */
function profile(email: string, overrides: Partial<ProviderProfile> = {}): ProviderProfile {
  lastAccount += 1;
  return {
    id: `provider-account-${String(lastAccount)}`,
    email,
    emailVerified: true,
    ...overrides,
  };
}

describe.skipIf(!runDatabaseTests).each(socialProviderIds)('OAuth sign-in with %s', (provider) => {
  let logs: ReturnType<typeof captureLogs>;
  let app: ReturnType<typeof createAuthApp>['app'];
  let mail: ReturnType<typeof createAuthApp>['email'];
  let providers: ReturnType<typeof simulateProviders>;

  beforeAll(async () => {
    database = await createTestDatabase();
    await migrateTestDatabase(database);
  });

  afterAll(async () => {
    await database.drop();
  });

  beforeEach(() => {
    logs = captureLogs();
    ({ app, email: mail } = createAuthApp(database, { logger: logs.logger }));
    providers = simulateProviders();
  });

  afterEach(() => {
    providers.restore();
  });

  /** A whole sign-in: start (with an optional invite), provider approval and callback. */
  async function signIn(
    who: ProviderProfile,
    options: { invite?: string; body?: Record<string, unknown> } = {},
  ) {
    const flow = await startSocialSignIn(app, provider, options);
    expect(flow.response.status).toBe(200);
    return await providerCallback(app, provider, flow, { code: providers.issueCode(who) });
  }

  async function expectSignUpRefused(response: Response, email: string) {
    expect(response.status).toBe(302);
    expect(redirectOf(response)).toMatchObject({
      target: testErrorURL,
      error: 'SIGN_UP_NOT_ALLOWED',
    });
    expect(sessionCookie(response)).toBeUndefined();
    expect(await users(email)).toBe(0);
  }

  describe('the start', () => {
    it('redirects to the provider with the API callback and the stage client only', async () => {
      const flow = await startSocialSignIn(app, provider);

      expect(flow.response.status).toBe(200);
      const authorizationURL = defined(flow.authorizationURL, 'an authorization URL');
      const { searchParams } = authorizationURL;
      expect(searchParams.get('redirect_uri')).toBe(callbackURLOf(provider));
      expect(searchParams.get('client_id')).toBe(testSocialCredentials[provider].clientId);
      expect(authorizationURL.href).not.toContain(testSocialCredentials[provider].clientSecret);
    });

    it('refuses an untrusted return destination before any state is stored', async () => {
      const before = await countWhere('SELECT count(*) AS n FROM verification', []);

      for (const [field, code] of [
        ['callbackURL', 'INVALID_CALLBACK_URL'],
        ['errorCallbackURL', 'INVALID_ERROR_CALLBACK_URL'],
        ['newUserCallbackURL', 'INVALID_NEW_USER_CALLBACK_URL'],
      ] as const) {
        const flow = await startSocialSignIn(app, provider, {
          body: { [field]: `${untrustedOrigin}/done` },
        });
        expect(flow.response.status).toBe(403);
        expect(await flow.response.json()).toMatchObject({ code });
      }
      expect(await countWhere('SELECT count(*) AS n FROM verification', [])).toBe(before);
    });

    it('refuses a start from an untrusted Origin', async () => {
      const flow = await startSocialSignIn(app, provider, { origin: untrustedOrigin });

      expect(flow.response.status).toBe(403);
      expect(await flow.response.json()).toMatchObject({ code: 'INVALID_ORIGIN' });
    });

    it('offers no ID token sign-in, so every sign-up goes through the callback', async () => {
      const email = `id-token-${provider}@example.test`;
      const { token } = await issueInvite(database.pool, email);

      const response = await call(app, 'POST', '/auth/sign-in/social', {
        body: { provider, idToken: { token: 'header.payload.signature' } },
        invite: token,
      });

      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ code: 'ID_TOKEN_NOT_SUPPORTED' });
      expect(await users(email)).toBe(0);
    });
  });

  describe('a first sign-in with AUTH_REQUIRE_INVITE=false', () => {
    beforeEach(() => {
      ({ app } = createAuthApp(database, { logger: logs.logger, requireInvite: false }));
    });

    it('creates the account without an invite and opens a session', async () => {
      const email = `open-${provider}@example.test`;

      const response = await signIn(profile(email));

      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe(`${trustedOrigin}/home`);
      expect(await users(email)).toBe(1);
      expect(await accountsOf(email)).toEqual([provider]);
      expect(sessionCookie(response)).toBeDefined();
    });

    it('refuses an email that the provider did not verify', async () => {
      const email = `open-unverified-${provider}@example.test`;

      await expectSignUpRefused(await signIn(profile(email, { emailVerified: false })), email);
    });
  });

  describe('a first sign-in with an invite', () => {
    it('creates the account, consumes the invite and opens a session; the next one needs none', async () => {
      const email = `new-${provider}@example.test`;
      const who = profile(email);
      const { token } = await issueInvite(database.pool, email);

      const first = await signIn(who, { invite: token });

      expect(first.status).toBe(302);
      expect(first.headers.get('Location')).toBe(`${trustedOrigin}/home`);
      expect(await users(email)).toBe(1);
      expect(await accountsOf(email)).toEqual([provider]);
      expect(await inviteConsumed(email)).toEqual([true]);
      const cookie = defined(sessionCookie(first), 'a session cookie');
      const session = await call(app, 'GET', '/auth/get-session', { cookie });
      expect(await session.json()).toMatchObject({ user: { email, emailVerified: true } });
      // The provider was asked to exchange the code for this callback, with the stage client.
      expect(providers.tokenRequests.at(-1)?.get('redirect_uri')).toBe(callbackURLOf(provider));

      const next = await signIn(who);

      expect(next.status).toBe(302);
      expect(next.headers.get('Location')).toBe(`${trustedOrigin}/home`);
      expect(sessionCookie(next)).toBeDefined();
      expect(await users(email)).toBe(1);
    });

    it.each([
      ['no invite', () => Promise.resolve(undefined)],
      ['a wrong token', () => Promise.resolve('sentinel-wrong-invite-token')],
      [
        "another email's invite",
        async () => (await issueInvite(database.pool, 'someone-else@example.test')).token,
      ],
    ])('refuses %s with SIGN_UP_NOT_ALLOWED and creates no user', async (_case, inviteFor) => {
      const email = `refused-${provider}-${String(lastAccount)}@example.test`;
      const invite = await inviteFor();
      const response = await signIn(profile(email), invite === undefined ? {} : { invite });

      await expectSignUpRefused(response, email);
    });

    it('refuses an expired invite', async () => {
      const email = `expired-${provider}@example.test`;
      const { token } = await issueInvite(
        database.pool,
        email,
        new Date(Date.now() - 8 * 86_400_000),
      );

      await expectSignUpRefused(await signIn(profile(email), { invite: token }), email);
      expect(await inviteConsumed(email)).toEqual([false]);
    });

    it('refuses an invite that was already used', async () => {
      const email = `used-${provider}@example.test`;
      const { token } = await issueInvite(database.pool, email);
      expect((await signIn(profile(email), { invite: token })).status).toBe(302);
      await database.pool.query(
        'DELETE FROM "user" WHERE email = $1', // the invite stays consumed
        [email],
      );

      await expectSignUpRefused(await signIn(profile(email), { invite: token }), email);
    });

    it('refuses an email that the provider did not verify, and keeps the invite', async () => {
      const email = `unverified-${provider}@example.test`;
      const { token } = await issueInvite(database.pool, email);

      const response = await signIn(profile(email, { emailVerified: false }), { invite: token });

      await expectSignUpRefused(response, email);
      expect(await inviteConsumed(email)).toEqual([false]);
    });

    it('ignores an invite sent only in additionalData', async () => {
      const email = `additional-${provider}@example.test`;
      const { token } = await issueInvite(database.pool, email);

      const flow = await startSocialSignIn(app, provider, {
        body: {
          additionalData: {
            invite: token,
            certlabInviteHash: hashInviteToken(token),
            serverContext: { certlabInviteHash: hashInviteToken(token) },
          },
        },
      });
      expect(flow.response.status).toBe(200);
      // Before the callback, the stored OAuth state holds no trace of the invite token.
      const { rows } = await database.pool.query<{ stored: boolean }>(
        'SELECT bool_or(position($1 IN value) > 0) AS stored FROM verification',
        [token],
      );
      expect(rows[0]?.stored).toBe(false);

      const response = await providerCallback(app, provider, flow, {
        code: providers.issueCode(profile(email)),
      });

      await expectSignUpRefused(response, email);
      expect(await inviteConsumed(email)).toEqual([false]);
    });

    it('creates one account when the same invite is used twice in parallel', async () => {
      const email = `parallel-${provider}@example.test`;
      const { token } = await issueInvite(database.pool, email);
      const who = profile(email);
      const flows = await Promise.all(
        [1, 2].map(() => startSocialSignIn(app, provider, { invite: token })),
      );
      const responses = await withConsumptionBarrier(database, () =>
        Promise.all(
          flows.map((flow) =>
            providerCallback(app, provider, flow, { code: providers.issueCode(who) }),
          ),
        ),
      );

      const outcomes = responses.map((response) => redirectOf(response).error).sort();
      expect(outcomes).toEqual(['SIGN_UP_NOT_ALLOWED', null]);
      expect(await users(email)).toBe(1);
      expect(await inviteConsumed(email)).toEqual([true]);
    });

    describe('a failure after the consumption', () => {
      /**
       * Consumes a fresh invite, then fails the account insert of the same transaction with an
       * injected database error, and reports what stayed. Only the negative control passes `false`.
       */
      async function failAfterConsumption(transaction?: false) {
        const email = `rollback-${provider}-${String(transaction ?? true)}@example.test`;
        const { token } = await issueInvite(database.pool, email);
        await database.pool.query(`
          CREATE FUNCTION test_fail_account_insert() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'injected failure'; END $$;
          CREATE TRIGGER test_fail_account_insert BEFORE INSERT ON account
            FOR EACH ROW EXECUTE FUNCTION test_fail_account_insert();
        `);
        try {
          const { app: subject } = createAuthApp(database, {
            logger: logs.logger,
            ...(transaction === undefined ? {} : { transaction }),
          });
          const flow = await startSocialSignIn(subject, provider, { invite: token });
          const response = await providerCallback(subject, provider, flow, {
            code: providers.issueCode(profile(email)),
          });
          return {
            error: redirectOf(response).error,
            users: await users(email),
            inviteConsumed: (await inviteConsumed(email))[0],
          };
        } finally {
          await database.pool.query(`
            DROP TRIGGER test_fail_account_insert ON account;
            DROP FUNCTION test_fail_account_insert();
          `);
        }
      }

      it('rolls the user and the invite consumption back', async () => {
        const result = await failAfterConsumption();

        expect(result).toEqual({ error: 'unable_to_create_user', users: 0, inviteConsumed: false });
      });

      it('is detected when the adapter runs without transactions', async () => {
        const result = await failAfterConsumption(false);

        expect(result.users).toBe(1);
        expect(result.inviteConsumed).toBe(true);
      });
    });
  });

  describe('an existing account with a password', () => {
    it.each([true, false])(
      'is never linked (email verified by the provider: %s)',
      async (emailVerified) => {
        const email = `existing-${provider}-${String(emailVerified)}@example.test`;
        const { token } = await issueInvite(database.pool, email);
        await signUpConfirmed(
          { app, email: mail },
          { name: 'Tester', email, password },
          { invite: token },
        );
        const second = await issueInvite(database.pool, email);

        const response = await signIn(profile(email, { emailVerified }), { invite: second.token });

        expect(response.status).toBe(302);
        expect(redirectOf(response)).toMatchObject({
          target: testErrorURL,
          error: 'account_not_linked',
        });
        expect(sessionCookie(response)).toBeUndefined();
        expect(await accountsOf(email)).toEqual(['credential']);
        const original = await call(app, 'POST', '/auth/sign-in/email', {
          body: { email, password },
        });
        expect(original.status).toBe(200);
      },
    );
  });

  describe('failures go to a trusted destination', () => {
    it('sends a cancellation to the error page, or to a trusted errorCallbackURL', async () => {
      const email = `cancel-${provider}@example.test`;
      const { token } = await issueInvite(database.pool, email);

      const flow = await startSocialSignIn(app, provider, { invite: token });
      const cancelled = await providerCallback(app, provider, flow, { error: 'access_denied' });

      expect(redirectOf(cancelled)).toMatchObject({ target: testErrorURL, error: 'access_denied' });

      const withPage = await startSocialSignIn(app, provider, {
        invite: token,
        body: { errorCallbackURL: `${trustedOrigin}/sign-in` },
      });
      const cancelledToPage = await providerCallback(app, provider, withPage, {
        error: 'access_denied',
      });

      expect(redirectOf(cancelledToPage)).toMatchObject({
        target: `${trustedOrigin}/sign-in`,
        error: 'access_denied',
      });
      expect(await users(email)).toBe(0);
      expect(await inviteConsumed(email)).toEqual([false]);
    });

    it.each([
      ['no state', {}, 'state_not_found'],
      ['an unknown state', { state: 'sentinel-unknown-state' }, 'state_mismatch'],
    ])('answers a callback with %s on the error page', async (_case, flow, error) => {
      const response = await providerCallback(app, provider, flow, { code: 'test-code' });

      expect(response.status).toBe(302);
      expect(redirectOf(response)).toMatchObject({ target: testErrorURL, error });
      expect(providers.fetch).not.toHaveBeenCalled();
    });

    it('refuses a callback without the state cookie of the browser that started it', async () => {
      const flow = await startSocialSignIn(app, provider);

      const response = await providerCallback(
        app,
        provider,
        { state: defined(flow.state, 'a state') },
        {
          code: providers.issueCode(profile(`stolen-${provider}@example.test`)),
        },
      );

      expect(redirectOf(response)).toMatchObject({ target: testErrorURL, error: 'state_mismatch' });
      expect(providers.fetch).not.toHaveBeenCalled();
    });

    it('answers a code that the provider refuses with invalid_code', async () => {
      const flow = await startSocialSignIn(app, provider);

      const response = await providerCallback(app, provider, flow, { code: 'sentinel-bad-code' });

      expect(redirectOf(response)).toMatchObject({ target: testErrorURL, error: 'invalid_code' });
      expect(sessionCookie(response)).toBeUndefined();
    });
  });

  // GitHub keeps most addresses private: the API reads the primary address and its verified flag
  // from `GET /user/emails`, which the `user:email` scope allows (docs/auth-contract.md).
  describe.runIf(provider === 'github')('the GitHub email', () => {
    async function firstSignIn(email: string, overrides: Partial<ProviderProfile>) {
      const { token } = await issueInvite(database.pool, email);
      return await signIn(profile(email, overrides), { invite: token });
    }

    it.each([
      ['by default', {}],
      ['when the client asks for more', { scopes: ['read:user'] }],
    ])('asks GitHub for the user:email scope only %s', async (_case, body) => {
      const flow = await startSocialSignIn(app, provider, { body });

      const authorizationURL = defined(flow.authorizationURL, 'an authorization URL');
      expect(`${authorizationURL.origin}${authorizationURL.pathname}`).toBe(
        'https://github.com/login/oauth/authorize',
      );
      expect(authorizationURL.searchParams.get('scope')).toBe('user:email');
    });

    it.each([
      ['private (the default)', 'gh-private@example.test', {}],
      ['public', 'gh-public@example.test', { publicEmail: true }],
    ])('creates the account from a verified %s address', async (_case, email, github) => {
      const response = await firstSignIn(email, { github });

      expect(redirectOf(response).error).toBeNull();
      const cookie = defined(sessionCookie(response), 'a session cookie');
      const session = await call(app, 'GET', '/auth/get-session', { cookie });
      expect(await session.json()).toMatchObject({ user: { email, emailVerified: true } });
      expect(await inviteConsumed(email)).toEqual([true]);
    });

    it('uses the primary address when the account has several', async () => {
      const email = 'gh-primary@example.test';

      const response = await firstSignIn(email, {
        github: {
          emails: [
            { email: 'gh-secondary@example.test', primary: false, verified: true },
            { email, primary: true, verified: true },
          ],
        },
      });

      expect(sessionCookie(response)).toBeDefined();
      expect(await users(email)).toBe(1);
      expect(await users('gh-secondary@example.test')).toBe(0);
    });

    it.each([
      ['the address list is unavailable', 'gh-unavailable@example.test', 'unavailable' as const],
      ['the account has no address', 'gh-no-address@example.test', []],
    ])('answers email_not_found when %s and no address is public', async (_case, email, emails) => {
      const response = await firstSignIn(email, { github: { emails } });

      expect(redirectOf(response)).toEqual({ target: testErrorURL, error: 'email_not_found' });
      expect(sessionCookie(response)).toBeUndefined();
      expect(await users(email)).toBe(0);
      expect(await inviteConsumed(email)).toEqual([false]);
    });

    it.each([
      [
        'the primary address is not verified',
        'gh-unverified@example.test',
        { emailVerified: false },
      ],
      [
        'only the public address is known, with no verified flag',
        'gh-public-only@example.test',
        { github: { publicEmail: true, emails: 'unavailable' as const } },
      ],
    ])('refuses the sign-up when %s', async (_case, email, overrides) => {
      const response = await firstSignIn(email, overrides);

      await expectSignUpRefused(response, email);
      expect(await inviteConsumed(email)).toEqual([false]);
    });
  });

  it('keeps the invite, its hash, the code, the tokens and the email out of the logs', async () => {
    const email = `logs-${provider}@example.test`;
    const { token } = await issueInvite(database.pool, email);
    const code = providers.issueCode(profile(email));
    const flow = await startSocialSignIn(app, provider, { invite: token });
    const response = await providerCallback(app, provider, flow, { code });
    expect(response.status).toBe(302);
    // A refused sign-up and a failed exchange log too.
    await signIn(profile(`logs-refused-${provider}@example.test`));
    await providerCallback(app, provider, await startSocialSignIn(app, provider), {
      code: 'sentinel-bad-code',
    });

    const raw = logs.raw();
    expect(raw).not.toBe('');
    for (const value of [
      token,
      hashInviteToken(token),
      code,
      flow.state,
      testAccessToken,
      testSocialCredentials[provider].clientSecret,
      email,
      'logs-refused',
      'sentinel',
    ]) {
      expect(raw).not.toContain(value);
    }
  });
});
