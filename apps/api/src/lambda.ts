import { handle } from '@hono/aws-lambda';
import type { Context } from 'hono';

import { createApp } from './app';
import { safePlatformId, type PlatformIds } from './http/request-logging';
import type { Logger } from './observability/logger';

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
export function createHandler(logger?: Logger) {
  return handle(
    createApp({ ...(logger === undefined ? {} : { logger }), readPlatformIds: readLambdaIds }),
  );
}

/** AWS Lambda entry point for an API Gateway HTTP API (payload format 2.0). */
export const handler = createHandler();
