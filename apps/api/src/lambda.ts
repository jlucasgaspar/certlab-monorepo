import { handle } from '@hono/aws-lambda';
import type { Context } from 'hono';

import { createApp } from './app';
import type { AuthMount } from './auth/routes';
import { loadAuth, type SecretReader } from './auth/runtime';
import type { Environment } from './auth/settings';
import { ssmSecretReader } from './aws/parameters';
import { safePlatformId, type PlatformIds } from './http/request-logging';
import { createLogger, type Logger } from './observability/logger';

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

/** Builds the Lambda handler. Tests inject a logger; production uses the stdout default. */
export function createHandler(logger?: Logger, auth?: AuthMount) {
  return handle(
    createApp({
      ...(logger === undefined ? {} : { logger }),
      ...(auth === undefined ? {} : { auth }),
      readPlatformIds: readLambdaIds,
    }),
  );
}

export interface LambdaStartupOptions {
  env?: Environment;
  logger?: Logger;
  /** Defaults to SSM, with the parameter names of `AUTH_SECRET_PARAMETER` and `DATABASE_URL_PARAMETER`. */
  readSecret?: SecretReader;
}

/**
 * Runs once per execution environment (cold start). `AUTH_ENABLED` decides whether auth is
 * mounted; with `true`, the secrets are read from SSM before the first request, and a missing one
 * fails the startup, so no environment serves requests with a partial configuration.
 */
export async function startLambda({
  env = process.env,
  logger = createLogger(),
  readSecret = ssmSecretReader(env),
}: LambdaStartupOptions = {}) {
  const auth = await loadAuth({ env, logger, readSecret });
  return createHandler(logger, auth?.mount);
}

/** AWS Lambda entry point for an API Gateway HTTP API (payload format 2.0). */
export const handler = await startLambda();
