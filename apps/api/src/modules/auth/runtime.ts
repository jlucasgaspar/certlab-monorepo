import {
  createRuntimeDatabase,
  databaseConnection,
} from '../../infrastructure/db/runtime-database';
import type { EmailTransport } from '../../infrastructure/email/transport';
import { errorTypeOf } from '../../infrastructure/http/thrown-values';
import type { Logger } from '../../infrastructure/observability/logger';
import { createAuth, type Auth } from './better-auth/auth';
import type { AuthMount } from './http/routes';
import { getCookies } from 'better-auth/cookies';

import { sessionReader } from './better-auth/session-reader';
import {
  socialProviderConfig,
  socialProviderIds,
  type SocialCredentials,
} from './better-auth/social-providers';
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
 * Reads several secrets at once, so the cold start waits for one round of reads, not one per
 * secret. A failure is reported for the first setting in the given order, whatever finished first.
 */
async function readSecrets(read: SecretReader, settings: readonly string[]): Promise<string[]> {
  const results = await Promise.allSettled(settings.map((setting) => readSecret(read, setting)));
  return results.map((result) => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}

/** The secret settings of every OAuth provider, in `socialProviderIds` order: ID, then secret. */
const socialCredentialSettings = socialProviderIds.flatMap((id) => {
  const { clientId, clientSecret } = socialProviderConfig[id].settings;
  return [clientId, clientSecret];
});

/** The credentials of each provider, from the values read in `socialCredentialSettings` order. */
function socialCredentialsOf(values: readonly string[]): SocialCredentials {
  return Object.fromEntries(
    socialProviderIds.map((id, index) => [
      id,
      { clientId: values[2 * index], clientSecret: values[2 * index + 1] },
    ]),
  ) as SocialCredentials;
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

/**
 * How an entry point builds its email transport: Resend in the Lambda, memory locally. `secrets`
 * (such as `RESEND_API_KEY`) are read in the same round as the other secrets, and `create` gets
 * their values by setting. `create` may throw a `SettingError` (such as a missing `EMAIL_FROM`),
 * which stops the startup.
 */
export interface EmailSetup {
  secrets?: readonly string[];
  create: (env: Environment, secrets: Readonly<Record<string, string>>) => EmailTransport;
}

export interface LoadAuthOptions {
  env: Environment;
  logger: Logger;
  /**
   * Reads a secret by the name of its setting: `AUTH_SECRET`, `DATABASE_URL`, the OAuth
   * credentials of each provider (`GOOGLE_CLIENT_ID`, `GITHUB_CLIENT_SECRET` and the like) and
   * the secrets of `email`.
   */
  readSecret: SecretReader;
  /** The email transport of the entry point and the secrets it needs. */
  email: EmailSetup;
}

/**
 * Builds Better Auth when `AUTH_ENABLED` is `true`, or returns `undefined` when it is `false`.
 * A missing or invalid setting is logged with its name and rethrown, which stops the startup.
 */
export async function loadAuth({
  env,
  logger,
  readSecret: read,
  email: { secrets: emailSecrets = [], create: createEmailTransport },
}: LoadAuthOptions): Promise<LoadedAuth | undefined> {
  try {
    if (!readAuthEnabled(env)) return undefined;
    const settings = readAuthSettings(env);
    const [authSecret = '', databaseUrl = '', ...otherValues] = await readSecrets(read, [
      'AUTH_SECRET',
      'DATABASE_URL',
      ...socialCredentialSettings,
      ...emailSecrets,
    ]);
    if (authSecret.length < minimumSecretLength) throw new SettingError('AUTH_SECRET', 'invalid');
    const emailValues = otherValues.slice(socialCredentialSettings.length);
    const email = createEmailTransport(
      env,
      Object.fromEntries(emailSecrets.map((setting, index) => [setting, emailValues[index] ?? ''])),
    );
    // Reads only the first values, in `socialCredentialSettings` order.
    const socialCredentials = socialCredentialsOf(otherValues);
    const database = createRuntimeDatabase(databaseConnection(databaseUrl, 'DATABASE_URL'));
    const auth = createAuth({
      settings,
      secret: authSecret,
      database,
      logger,
      socialCredentials,
      email,
    });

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
