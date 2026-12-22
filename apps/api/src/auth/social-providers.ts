import type { SocialProviders } from 'better-auth/social-providers';

// The OAuth providers of docs/auth-contract.md ("OAuth providers", decision D1). Each provider has a
// client ID and a client secret per environment, read like the other secrets: SSM in stage, the
// environment locally. Admission, account linking and the error destinations are shared by every
// provider and live in the Better Auth configuration (src/auth/auth.ts), not here.

/** The providers of the route matrix, in the order the startup reads their credentials. */
export const socialProviderIds = ['google', 'github'] as const;

export type SocialProviderId = (typeof socialProviderIds)[number];

export interface ProviderCredentials {
  clientId: string;
  clientSecret: string;
}

export type SocialCredentials = Readonly<Record<SocialProviderId, ProviderCredentials>>;

/**
 * Per provider: the secret settings of its credentials and its Better Auth options. Every id of
 * `socialProviderIds` needs an entry, so a new provider cannot be read without being configured.
 *
 * Only the redirect flow of the route matrix signs in: the Google ID token sign-in of
 * `POST /sign-in/social` (an `idToken` body) is off, so every OAuth sign-up goes through the
 * callback, where admission reads the server-trusted invite. GitHub has no ID token sign-in.
 *
 * GitHub asks only for `user:email`, not the library default `read:user user:email`: the public
 * profile (`GET /user`) needs no scope, and `user:email` lets `GET /user/emails` return a private
 * address with its verified flag (docs/auth-contract.md, "OAuth providers").
 */
export const socialProviderConfig = {
  google: {
    settings: { clientId: 'GOOGLE_CLIENT_ID', clientSecret: 'GOOGLE_CLIENT_SECRET' },
    options: { disableIdTokenSignIn: true },
  },
  github: {
    settings: { clientId: 'GITHUB_CLIENT_ID', clientSecret: 'GITHUB_CLIENT_SECRET' },
    options: { disableDefaultScope: true, scope: ['user:email'] },
  },
} as const satisfies Record<
  SocialProviderId,
  { settings: Record<keyof ProviderCredentials, string>; options: object }
>;

/** The `socialProviders` option of Better Auth. */
export function socialProviders(credentials: SocialCredentials): SocialProviders {
  return Object.fromEntries(
    socialProviderIds.map((id) => [
      id,
      { ...credentials[id], ...socialProviderConfig[id].options },
    ]),
  );
}
