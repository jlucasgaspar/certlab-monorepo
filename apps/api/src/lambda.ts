import {
  handle,
  type ApiGatewayRequestContextV2,
  type LambdaContext,
  type LambdaEvent,
} from '@hono/aws-lambda';
import type { Context } from 'hono';

import { createApp } from './app';
import { ssmSecretReader } from './infrastructure/aws/parameters';
import { createResendTransport, readEmailSender } from './infrastructure/email/resend';
import { safePlatformId, type PlatformIds } from './infrastructure/http/request-logging';
import { createLogger, type Logger } from './infrastructure/observability/logger';
import { clientIpHeader, type AuthMount } from './modules/auth/http/routes';
import { loadAuth, type EmailSetup, type SecretReader } from './modules/auth/runtime';
import type { Environment } from './modules/auth/settings';

interface LambdaBindings {
  event?: { requestContext?: { requestId?: unknown } };
  lambdaContext?: { awsRequestId?: unknown };
}

/** The API Gateway request id and the Lambda invocation id, when the event carries them. */
function readLambdaIds(c: Context): PlatformIds {
  const { event, lambdaContext } = (c.env as LambdaBindings | undefined) ?? {};
  const apiGatewayRequestId = safePlatformId(event?.requestContext?.requestId);
  const lambdaRequestId = safePlatformId(lambdaContext?.awsRequestId);

  return {
    ...(apiGatewayRequestId === undefined ? {} : { apiGatewayRequestId }),
    ...(lambdaRequestId === undefined ? {} : { lambdaRequestId }),
  };
}

/** An HTTP API payload 2.0 event, the only kind the stage API Gateway sends. */
type HttpApiEvent = Extract<LambdaEvent, { requestContext: ApiGatewayRequestContextV2 }>;

/**
 * The event with the client IP header set from `requestContext.http.sourceIp` (payload 2.0), the
 * address API Gateway saw. Any incoming header of that name, in any case, is dropped first, so a
 * client never chooses its rate-limit key (docs/auth-contract.md, "Key source").
 */
function withClientIp(event: HttpApiEvent): HttpApiEvent {
  const headers = Object.fromEntries(
    Object.entries(event.headers).filter(([name]) => name.toLowerCase() !== clientIpHeader),
  );
  headers[clientIpHeader] = event.requestContext.http.sourceIp;
  return { ...event, headers };
}

/** Builds the Lambda handler. Tests inject a logger; production uses the stdout default. */
export function createHandler(logger?: Logger, auth?: AuthMount) {
  const lambda = handle(
    createApp({
      ...(logger === undefined ? {} : { logger }),
      auth,
      readPlatformIds: readLambdaIds,
    }),
  );
  return (event: HttpApiEvent, lambdaContext?: LambdaContext) =>
    lambda(withClientIp(event), lambdaContext);
}

export interface LambdaStartupOptions {
  env?: Environment;
  logger?: Logger;
  /**
   * Defaults to SSM, with the parameter name of each secret in `<SETTING>_PARAMETER`, such as
   * `AUTH_SECRET_PARAMETER` or `GOOGLE_CLIENT_SECRET_PARAMETER`.
   */
  readSecret?: SecretReader;
  /** Defaults to Resend, from the sender address of `EMAIL_FROM` and the key of `RESEND_API_KEY`. */
  email?: EmailSetup;
}

/**
 * The stage transport (docs/auth-contract.md, "Email transport"): Resend from `EMAIL_FROM`, with
 * the API key of the SSM parameter named by `RESEND_API_KEY_PARAMETER`.
 */
const resendEmail: EmailSetup = {
  secrets: ['RESEND_API_KEY'],
  create: (env, secrets) =>
    createResendTransport({ sender: readEmailSender(env), apiKey: secrets.RESEND_API_KEY ?? '' }),
};

/**
 * Runs once per execution environment (cold start). `AUTH_ENABLED` decides whether auth is
 * mounted; with `true`, the secrets (the Resend API key included) are read from SSM and the sender
 * from `EMAIL_FROM` before the first request, and a missing one fails the startup, so no
 * environment serves requests with a partial configuration.
 */
export async function startLambda({
  env = process.env,
  logger = createLogger(),
  readSecret = ssmSecretReader(env),
  email = resendEmail,
}: LambdaStartupOptions = {}) {
  const auth = await loadAuth({ env, logger, readSecret, email });
  return createHandler(logger, auth?.mount);
}

/** AWS Lambda entry point for an API Gateway HTTP API (payload format 2.0). */
export const handler = await startLambda();
