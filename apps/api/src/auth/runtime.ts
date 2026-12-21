import { createRuntimeDatabase, databaseConnection } from '../db/runtime-database';
import type { EmailTransport } from '../email/transport';
import { errorTypeOf } from '../http/thrown-values';
import type { Logger } from '../observability/logger';
import { createAuth, type Auth } from './auth';
import type { AuthMount } from './routes';
import { getCookies } from 'better-auth/cookies';

import { sessionReader } from './session';
import { credentialSettings, socialProviderIds, type SocialCredentials } from './social-providers';
import {
  readAuthEnabled,
  readAuthSettings,
  SettingError,
  type AuthSettings,
  type Environment,
} from './settings';

// Startup of auth in an entry point. With `AUTH_ENABLED=false` nothing is read: no secret, no
// database, and `/auth/*` stays unmounted. With `true`, every required setting and secret must be
// present, or the startup fails with one log line that names the setting, never its value.

/**
 * Reads one secret. `setting` is the name of the setting that the caller resolves (for example the
 * environment variable that holds the SSM parameter name), used in errors and logs.
 */
export type SecretReader = (setting: string) => Promise<string | undefined>;

/** The shortest auth secret accepted: 32 characters, as Better Auth recommends. */
const minimumSecretLength = 32;

async function readSecret(read: SecretReader, setting: string): Promise<string> {
  let value: string | undefined;
  try {
    value = await read(setting);
  } catch (error) {
    if (error instanceof SettingError) throw error;
    // The cause (for example a missing parameter or a denied read) keeps only its type.
    throw new SettingError(setting, 'missing', errorTypeOf(error));
  }
  if (value === undefined || value === '') throw new SettingError(setting, 'missing');
  return value;
}

/**
 * The client ID and secret of every OAuth provider. Each one is required when auth is on, like the
 * auth secret: a missing value stops the startup with the name of its setting.
 */
async function readSocialCredentials(read: SecretReader): Promise<SocialCredentials> {
  const entries = [];
  for (const provider of socialProviderIds) {
    const settings = credentialSettings(provider);
    entries.push([
      provider,
      {
        clientId: await readSecret(read, settings.clientId),
        clientSecret: await readSecret(read, settings.clientSecret),
      },
    ] as const);
  }
  return Object.fromEntries(entries) as SocialCredentials;
}

/** What the app mounts for a Better Auth instance: `/auth/*` and the session check. */
export function createAuthMount(auth: Auth, settings: AuthSettings): AuthMount {
  return {
    trustedOrigins: settings.trustedOrigins,
    handler: auth.handler,
    readSession: sessionReader(auth),
    sessionCookieName: getCookies(auth.options).sessionToken.name,
  };
}

export interface LoadedAuth {
  mount: AuthMount;
  /** The transactional email transport of the entry point (D7), for the auth emails. */
  email: EmailTransport;
  close: () => Promise<void>;
}

export interface LoadAuthOptions {
  env: Environment;
  logger: Logger;
  /**
   * Reads a secret by the name of its setting: `AUTH_SECRET`, `DATABASE_URL` and the OAuth
   * credentials (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`).
   */
  readSecret: SecretReader;
  /**
   * Builds the email transport of the entry point: SES in the Lambda, memory locally. It may
   * throw a `SettingError` (such as a missing `EMAIL_FROM`), which stops the startup.
   */
  createEmailTransport: (env: Environment) => EmailTransport;
}

/**
 * Builds Better Auth when `AUTH_ENABLED` is `true`, or returns `undefined` when it is `false`.
 * A missing or invalid setting is logged with its name and rethrown, which stops the startup.
 */
export async function loadAuth({
  env,
  logger,
  readSecret: read,
  createEmailTransport,
}: LoadAuthOptions): Promise<LoadedAuth | undefined> {
  try {
    if (!readAuthEnabled(env)) return undefined;
    const settings = readAuthSettings(env);
    const email = createEmailTransport(env);
    const authSecret = await readSecret(read, 'AUTH_SECRET');
    if (authSecret.length < minimumSecretLength) throw new SettingError('AUTH_SECRET', 'invalid');
    const socialCredentials = await readSocialCredentials(read);
    const databaseUrl = await readSecret(read, 'DATABASE_URL');
    const database = createRuntimeDatabase(databaseConnection(databaseUrl, 'DATABASE_URL'));
    const auth = createAuth({ settings, secret: authSecret, database, logger, socialCredentials });

    return {
      mount: createAuthMount(auth, settings),
      email,
      close: () => database.pool.end(),
    };
  } catch (error) {
    if (error instanceof SettingError) {
      const { causeType } = error;
      logger.error(
        { setting: error.setting, ...(causeType === undefined ? {} : { errorType: causeType }) },
        'auth startup failed: a required setting is missing or invalid',
      );
    } else {
      logger.error({ errorType: errorTypeOf(error) }, 'auth startup failed');
    }
    throw error;
  }
}
