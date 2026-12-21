import { randomBytes } from 'node:crypto';

import { vi } from 'vitest';

import type { SocialProviderId } from '../../src/auth/social-providers';
import { call, defined, testSettings, trustedOrigin, type CallOptions } from './auth-harness';
import type { createApp } from '../../src/app';

// Simulated OAuth providers for the tests. `fetch` is replaced, so the provider endpoints that
// Better Auth calls (the token exchange and, for some providers, the user API) answer from memory,
// and any other outgoing request fails the test: nothing reaches the network. Every value is a test
// value.

type App = ReturnType<typeof createApp>;

/** One address of `GET https://api.github.com/user/emails`. */
export interface GitHubEmail {
  email: string;
  primary: boolean;
  verified: boolean;
}

/** What the provider reports about the person who signed in. */
export interface ProviderProfile {
  /** The provider account id: Google `sub`, GitHub `id`. */
  id: string;
  email: string;
  emailVerified: boolean;
  name?: string;
  /**
   * GitHub only. `publicEmail` puts `email` on the public profile (`GET /user`); by default it is
   * private (`null`), as for most accounts. `emails` replaces the default list of
   * `GET /user/emails` (`email` as the primary address, with `emailVerified`), and `'unavailable'`
   * makes that endpoint answer 403, as without the `user:email` scope.
   */
  github?: { publicEmail?: boolean; emails?: GitHubEmail[] | 'unavailable' };
}

/** An access token of the simulated provider, so tests can check it never reaches a log. */
export const testAccessToken = 'sentinel-provider-access-token';

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** A JWT with no signature: Better Auth decodes the Google ID token of the token response. */
function unsignedJwt(claims: Record<string, unknown>) {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'RS256', typ: 'JWT' })}.${part(claims)}.c2lnbmF0dXJl`;
}

type FetchInput = string | URL | Request;

async function formOf(input: FetchInput, init?: RequestInit) {
  if (input instanceof Request) return new URLSearchParams(await input.text());
  const body = init?.body;
  if (body instanceof URLSearchParams) return body;
  return new URLSearchParams(typeof body === 'string' ? body : '');
}

function headersOf(input: FetchInput, init?: RequestInit) {
  return input instanceof Request ? input.headers : new Headers(init?.headers);
}

function urlOf(input: FetchInput) {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

/**
 * Replaces `fetch` with the endpoints of the simulated providers. `issueCode` returns the
 * authorization code that the provider would put on the callback for a profile; an unknown code
 * gets the token error of a real provider. Call `restore` in `afterEach`.
 */
export function simulateProviders() {
  const codes = new Map<string, ProviderProfile>();
  const tokenRequests: URLSearchParams[] = [];
  /** GitHub access tokens and the profile each one reads. */
  const githubTokens = new Map<string, ProviderProfile>();
  const githubProfileOf = (input: FetchInput, init?: RequestInit) => {
    const authorization = headersOf(input, init).get('Authorization') ?? '';
    return githubTokens.get(authorization.replace(/^Bearer /i, ''));
  };

  const fetchMock = vi.fn(async (input: FetchInput, init?: RequestInit) => {
    const url = urlOf(input);
    if (url === 'https://oauth2.googleapis.com/token') {
      const form = await formOf(input, init);
      tokenRequests.push(form);
      const profile = codes.get(form.get('code') ?? '');
      if (profile === undefined) return json({ error: 'invalid_grant' }, 400);
      return json({
        access_token: testAccessToken,
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'openid email profile',
        id_token: unsignedJwt({
          iss: 'https://accounts.google.com',
          aud: form.get('client_id'),
          sub: profile.id,
          email: profile.email,
          email_verified: profile.emailVerified,
          name: profile.name ?? 'Tester',
        }),
      });
    }
    if (url === 'https://github.com/login/oauth/access_token') {
      const form = await formOf(input, init);
      tokenRequests.push(form);
      const profile = codes.get(form.get('code') ?? '');
      // GitHub answers a refused code with 200 and an `error` field.
      if (profile === undefined) return json({ error: 'bad_verification_code' });
      const accessToken = `${testAccessToken}-${String(githubTokens.size + 1)}`;
      githubTokens.set(accessToken, profile);
      return json({ access_token: accessToken, token_type: 'bearer', scope: 'user:email' });
    }
    if (url === 'https://api.github.com/user') {
      const profile = githubProfileOf(input, init);
      if (profile === undefined) return json({ message: 'Bad credentials' }, 401);
      return json({
        id: profile.id,
        login: `login-${profile.id}`,
        name: profile.name ?? 'Tester',
        email: profile.github?.publicEmail === true ? profile.email : null,
        avatar_url: null,
      });
    }
    if (url === 'https://api.github.com/user/emails') {
      const profile = githubProfileOf(input, init);
      if (profile === undefined) return json({ message: 'Bad credentials' }, 401);
      const emails = profile.github?.emails ?? [
        { email: profile.email, primary: true, verified: profile.emailVerified },
      ];
      if (emails === 'unavailable') return json({ message: 'Resource not accessible' }, 403);
      return json(emails.map((entry) => ({ ...entry, visibility: null })));
    }
    throw new Error(`Unexpected outgoing request in a test: ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);

  return {
    fetch: fetchMock,
    tokenRequests,
    issueCode(profile: ProviderProfile) {
      const code = `test-code-${randomBytes(8).toString('hex')}`;
      codes.set(code, profile);
      return code;
    },
    restore: () => vi.unstubAllGlobals(),
  };
}

/** The OAuth flow that `POST /auth/sign-in/social` started. */
export interface StartedFlow {
  response: Response;
  /** Absent when the start was refused. */
  authorizationURL?: URL;
  state?: string;
  /** The signed state cookie, `name=value`, that the browser sends back on the callback. */
  cookie?: string;
}

/** Starts a sign-in with a provider, as the Web UI would, with an optional invite. */
export async function startSocialSignIn(
  app: App,
  provider: SocialProviderId,
  { body = {}, ...options }: Omit<CallOptions, 'body'> & { body?: Record<string, unknown> } = {},
): Promise<StartedFlow> {
  const response = await call(app, 'POST', '/auth/sign-in/social', {
    body: { provider, callbackURL: `${trustedOrigin}/home`, ...body },
    ...options,
  });
  if (response.status !== 200) {
    return { response };
  }
  const { url } = (await response.clone().json()) as { url: string };
  const authorizationURL = new URL(url);
  const cookie = defined(
    response.headers
      .getSetCookie()
      .find((value) => value.split('=')[0]?.endsWith('.state'))
      ?.split(';')[0],
    'the state cookie',
  );
  return {
    response,
    authorizationURL,
    state: defined(authorizationURL.searchParams.get('state') ?? undefined, 'a state'),
    cookie,
  };
}

/** The provider redirect back to the API callback, with the browser's state cookie. */
export async function providerCallback(
  app: App,
  provider: SocialProviderId,
  flow: Pick<StartedFlow, 'state' | 'cookie'>,
  query: Record<string, string>,
) {
  const params = new URLSearchParams({
    ...(flow.state === undefined ? {} : { state: flow.state }),
    ...query,
  });
  return await call(app, 'GET', `/auth/callback/${provider}?${params.toString()}`, {
    ...(flow.cookie === undefined ? {} : { cookie: flow.cookie }),
  });
}

/** The redirect of a callback: its target without the query, and the `error` code, if any. */
export function redirectOf(response: Response) {
  const location = new URL(defined(response.headers.get('Location') ?? undefined, 'a Location'));
  return {
    target: `${location.origin}${location.pathname}`,
    error: location.searchParams.get('error'),
  };
}

/** The trusted error page of the test settings (docs/auth-contract.md, "Origins"). */
export const testErrorURL = `${trustedOrigin}/auth/error`;

/** The callback URL that the simulated provider must receive in the token exchange. */
export const callbackURLOf = (provider: SocialProviderId) =>
  `${testSettings.baseURL}/auth/callback/${provider}`;
