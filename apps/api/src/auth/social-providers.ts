import type { SocialProviders } from 'better-auth/social-providers';

// The OAuth providers of docs/auth-contract.md ("OAuth providers", decision D1). Each provider has a
// client ID and a client secret per environment, read like the other secrets: SSM in stage, the
// environment locally. Admission, account linking and the error destinations are shared by every
// provider and live in the Better Auth configuration (src/auth/auth.ts), not here.

/** The providers of the route matrix, in the order the startup reads their credentials. */
export const socialProviderIds = ['google'] as const;

export type SocialProviderId = (typeof socialProviderIds)[number];

export interface ProviderCredentials {
  clientId: string;
  clientSecret: string;
}

export type SocialCredentials = Readonly<Record<SocialProviderId, ProviderCredentials>>;

/** The secret settings of a provider: `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. */
export function credentialSettings(provider: SocialProviderId) {
  const prefix = provider.toUpperCase();
  return { clientId: `${prefix}_CLIENT_ID`, clientSecret: `${prefix}_CLIENT_SECRET` } as const;
}

/**
 * The `socialProviders` option of Better Auth. Only the redirect flow of the route matrix signs in:
 * the Google ID token sign-in of `POST /sign-in/social` (an `idToken` body) is off, so every OAuth
 * sign-up goes through the callback, where admission reads the server-trusted invite.
 */
export function socialProviders(credentials: SocialCredentials): SocialProviders {
  return {
    google: { ...credentials.google, disableIdTokenSignIn: true },
  };
}
