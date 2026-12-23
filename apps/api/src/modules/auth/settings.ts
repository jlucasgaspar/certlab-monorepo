// Non-secret auth settings, read from environment variables at startup (docs/auth-contract.md,
// "Configuration per environment"). Terraform sets them on the stage Lambda; the local server reads
// them from the shell or a Git-ignored env file. A missing, empty or invalid setting stops the
// startup with an error that names the setting, never its value.

/** A required setting is missing, empty or invalid. The message names the setting only. */
export class SettingError extends Error {
  override name = 'SettingError';

  constructor(
    readonly setting: string,
    reason: 'missing' | 'invalid',
    /** The type of the error that caused it, never its message. */
    readonly causeType?: string,
  ) {
    super(`${setting} is ${reason === 'missing' ? 'not set' : 'invalid'}.`);
  }
}

export type Environment = Readonly<Record<string, string | undefined>>;

export interface AuthSettings {
  /** Public origin of the API, such as `https://api.stage.certlab.app`. Better Auth adds `/auth`. */
  baseURL: string;
  /** Origins of the Web UI that may call the API with credentials (Better Auth and CORS). */
  trustedOrigins: readonly string[];
  /** Cookie name prefix, one per environment. */
  cookiePrefix: string;
  /** Marks cookies `Secure` and adds the `__Secure-` prefix. On in stage and production. */
  secureCookies: boolean;
  /**
   * `AUTH_REQUIRE_INVITE`: `true` (the default) creates an account only with a maintainer invite;
   * `false` lets anyone sign up (docs/auth-contract.md, "Admission in stage").
   */
  requireInvite: boolean;
}

function required(env: Environment, setting: string): string {
  const value = env[setting];
  if (value === undefined || value.trim() === '') throw new SettingError(setting, 'missing');
  return value.trim();
}

function flag(env: Environment, setting: string, fallback?: boolean): boolean {
  const value = env[setting];
  if ((value === undefined || value === '') && fallback !== undefined) return fallback;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new SettingError(setting, value === undefined || value === '' ? 'missing' : 'invalid');
}

/** An origin with no path, query or credentials, as `URL.origin` writes it. */
function origin(value: string, setting: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SettingError(setting, 'invalid');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== value) {
    throw new SettingError(setting, 'invalid');
  }
  return url.origin;
}

/**
 * `AUTH_ENABLED`, read once at startup: `true` mounts `/auth/*` and its CORS, `false` leaves them
 * unmounted so they answer the application 404. Unset means `false`, so the local server and the
 * tests start without auth; Terraform always sets it in stage.
 */
export function readAuthEnabled(env: Environment): boolean {
  return flag(env, 'AUTH_ENABLED', false);
}

/** The non-secret settings that auth needs when `AUTH_ENABLED` is `true`. */
export function readAuthSettings(env: Environment): AuthSettings {
  const trustedOrigins = required(env, 'AUTH_TRUSTED_ORIGINS')
    .split(',')
    .map((entry) => origin(entry.trim(), 'AUTH_TRUSTED_ORIGINS'));
  const cookiePrefix = required(env, 'AUTH_COOKIE_PREFIX');
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(cookiePrefix)) {
    throw new SettingError('AUTH_COOKIE_PREFIX', 'invalid');
  }

  return {
    baseURL: origin(required(env, 'AUTH_BASE_URL'), 'AUTH_BASE_URL'),
    trustedOrigins,
    cookiePrefix,
    secureCookies: flag(env, 'AUTH_SECURE_COOKIES'),
    requireInvite: flag(env, 'AUTH_REQUIRE_INVITE', true),
  };
}
