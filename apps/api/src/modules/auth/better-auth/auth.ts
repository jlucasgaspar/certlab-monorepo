import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { isAPIError } from 'better-auth/api';

import type { RuntimeDatabase } from '../../../infrastructure/db/runtime-database';
import { EmailSendError, type EmailTransport } from '../../../infrastructure/email/transport';
import { errorTypeOf } from '../../../infrastructure/http/thrown-values';
import type { Logger } from '../../../infrastructure/observability/logger';
import { authBasePath, clientIpHeader, disabledLibraryPaths } from '../http/routes';
import * as authSchema from '../persistence/schema';
import { admitUser, admitUserWithoutInvite, stageAdmission } from '../rules/admission';
import { deleteUserVerifications } from '../rules/deletion';
import { verificationEmailSender, verificationTokenExpiresIn } from '../rules/email-verification';
import { resetPasswordSender, vetoResetWithoutPassword } from '../rules/password-reset';
import { createSessionPolicy } from '../rules/session-policy';
import type { AuthSettings } from '../settings';
import { authRateLimit } from './rate-limit';
import { socialProviders, type SocialCredentials } from './social-providers';

// The Better Auth 1.7.30 configuration of docs/auth-contract.md. Each option cites the rule of the
// contract it implements; the defaults it relies on were checked against the sources of 1.7.30.

const day = 24 * 60 * 60;

export interface AuthOptions {
  settings: AuthSettings;
  /** `BETTER_AUTH_SECRET` of the environment, read from SSM in stage. */
  secret: string;
  database: RuntimeDatabase;
  logger: Logger;
  /** Client ID and secret of each OAuth provider, read from SSM in stage. */
  socialCredentials: SocialCredentials;
  /** The transactional email transport (D7): Resend in stage, memory locally and in tests. */
  email: EmailTransport;
  /**
   * Runs each flow in a real database transaction. Always `true`; the tests turn it off once to
   * prove that the rollback test detects an adapter without transactions.
   */
  transaction?: boolean;
}

/**
 * Routes the Better Auth logger to the application logger at `warn` and above. Messages and
 * arguments can hold an email address or a database error with values, so only the level, a fixed
 * message and the type of an error argument are logged, with the provider error type of a failed
 * email send (D7).
 */
function libraryLogger(logger: Logger) {
  return {
    level: 'warn' as const,
    log: (level: 'debug' | 'info' | 'warn' | 'error', _message: string, ...args: unknown[]) => {
      if (level !== 'warn' && level !== 'error') return;
      const error = args.find((arg) => arg instanceof Error);
      logger[level](
        {
          source: 'better-auth',
          ...(error === undefined ? {} : { errorType: errorTypeOf(error) }),
          ...(error instanceof EmailSendError ? { causeType: error.causeType } : {}),
        },
        'auth library message',
      );
    },
  };
}

/**
 * The trusted error page of the Web UI: `/auth/error` on the first trusted origin, such as
 * `https://stage.certlab.app/auth/error` in stage. The code goes in the `error` query parameter.
 */
function oauthErrorURL(settings: Pick<AuthSettings, 'trustedOrigins'>): string {
  return `${webOrigin(settings)}/auth/error`;
}

/** The first trusted origin, the Web UI, such as `https://stage.certlab.app` in stage. */
function webOrigin(settings: Pick<AuthSettings, 'trustedOrigins'>): string {
  const [origin] = settings.trustedOrigins;
  if (origin === undefined) throw new Error('No trusted origin for the Web UI.');
  return origin;
}

/**
 * Where the emails load their fonts from: the `/fonts` folder of the Web UI, which serves the woff2
 * files of the design system (docs/auth-contract.md, "Password reset"). A client that cannot load
 * them uses the system stack.
 */
function emailFontBase(settings: Pick<AuthSettings, 'trustedOrigins'>): string {
  return `${webOrigin(settings)}/fonts`;
}

export function createAuth({
  settings,
  secret,
  database,
  logger,
  socialCredentials,
  email,
  transaction = true,
}: AuthOptions) {
  const log = libraryLogger(logger);
  const errorURL = oauthErrorURL(settings);

  return betterAuth({
    appName: 'Certlab',
    baseURL: settings.baseURL,
    basePath: authBasePath,
    secret,
    trustedOrigins: [...settings.trustedOrigins],
    database: drizzleAdapter(database.db, { provider: 'pg', schema: authSchema, transaction }),
    // Email and password. A password account gets no session until its email is verified (D3 as
    // revised on 2026-12-22). A reset token lasts 1 hour and works once, and a reset revokes every
    // session of the user (D5).
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      sendResetPassword: resetPasswordSender(email, emailFontBase(settings)),
      resetPasswordTokenExpiresIn: 60 * 60,
      revokeSessionsOnPasswordReset: true,
    },
    // Email verification (docs/auth-contract.md, "Email verification"): a single-use link valid for
    // 1 hour, sent on sign-up and on `POST /send-verification-email`, never on sign-in. It does not
    // sign the person in: they sign in with email and password afterwards.
    emailVerification: {
      sendVerificationEmail: verificationEmailSender(email, emailFontBase(settings), log),
      sendOnSignUp: true,
      sendOnSignIn: false,
      autoSignInAfterVerification: false,
      expiresIn: verificationTokenExpiresIn,
    },
    // Google (and GitHub) sign-in through the redirect flow only (D1).
    socialProviders: socialProviders(socialCredentials),
    // An OAuth sign-in never links to an existing account with the same email (D2): the callback
    // redirects with `error=account_not_linked`, and no `account` row is added.
    account: { accountLinking: { enabled: false } },
    // Database sessions: 7 days, refreshed once a day of use, no cookie cache (D4).
    session: { expiresIn: 7 * day, updateAge: day, cookieCache: { enabled: false } },
    // Immediate deletion, with no confirmation email: no `sendDeleteAccountVerification` (D6).
    user: { deleteUser: { enabled: true } },
    advanced: {
      cookiePrefix: settings.cookiePrefix,
      useSecureCookies: settings.secureCookies,
      // Host-only cookies: no `Domain` attribute.
      crossSubDomainCookies: { enabled: false },
      defaultCookieAttributes: { httpOnly: true, sameSite: 'lax' },
      // The origin and CSRF checks stay on. Better Auth 1.7.30 turns both off by default when
      // NODE_ENV is `test`, so they are set explicitly: the tests exercise the stage behavior.
      disableOriginCheck: false,
      disableCSRFCheck: false,
      // Never `X-Forwarded-For` or another client header (docs/auth-contract.md, "Rate limits").
      ipAddress: { ipAddressHeaders: [clientIpHeader] },
    },
    // The D8 limits, counted in the shared `rate_limit` table (docs/auth-contract.md, "Rate limits").
    rateLimit: authRateLimit(database),
    telemetry: { enabled: false },
    disabledPaths: [...disabledLibraryPaths],
    logger: log,
    onAPIError: {
      // OAuth errors without a valid `errorCallbackURL` go to the trusted error page of the Web UI,
      // never to the library's own `/auth/error` page (docs/auth-contract.md, "Origins").
      errorURL,
      // Replaces the router's own logging, which writes error messages to the console.
      onError: (error) => {
        if (!isAPIError(error) || error.statusCode >= 500) {
          log.log('error', '', error);
        }
      },
    },
    hooks: { before: createSessionPolicy(settings.trustedOrigins) },
    databaseHooks: {
      user: {
        // Admission in stage: an invite per email, unless `AUTH_REQUIRE_INVITE` is `false`.
        create: { before: settings.requireInvite ? admitUser : admitUserWithoutInvite },
        delete: { before: deleteUserVerifications },
      },
      // D5: no reset token for an account without a password.
      verification: { create: { before: vetoResetWithoutPassword } },
    },
    plugins: [stageAdmission],
  });
}

export type Auth = ReturnType<typeof createAuth>;
