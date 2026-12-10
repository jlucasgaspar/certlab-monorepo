import { swaggerUI } from '@hono/swagger-ui';
import { OpenAPIHono } from '@hono/zod-openapi';
import { requestId } from 'hono/request-id';

import { errorResponse } from './http/errors';
import { createHealthRoutes } from './health/routes';
import {
  requestLogging,
  type PlatformIdsReader,
  type RequestLoggingVariables,
} from './http/request-logging';
import { errorTypeOf, normalizeThrownValues } from './http/thrown-values';
import { createLogger, type Logger } from './observability/logger';
import { openApiConfig } from './openapi';

export interface AppOptions {
  /** Serves `/openapi.json` and the Swagger UI at `/docs`. Local development only. */
  docs?: boolean;
  /** Where request logs go. Defaults to JSON lines on stdout. */
  logger?: Logger;
  /** Reads runtime identifiers (for example AWS request ids) to log next to the request id. */
  readPlatformIds?: PlatformIdsReader;
}

export interface AppEnv {
  Variables: RequestLoggingVariables & { requestId: string };
}

/**
 * The runtime independent Hono application. Entry points (Node, Lambda)
 * only adapt it to a runtime; nothing here depends on one.
 */
export function createApp(options: AppOptions = {}) {
  const app = new OpenAPIHono<AppEnv>();

  // Every request carries a request id (`X-Request-Id`): a valid incoming value is
  // kept, otherwise one is generated. It is also exposed as `c.get('requestId')`.
  app.use(requestId());
  app.use(requestLogging(options.logger ?? createLogger(), options.readPlatformIds));
  app.use(normalizeThrownValues);

  app.route('/', createHealthRoutes());
  app.notFound((c) => errorResponse(c, 404, 'not_found'));

  // Any error thrown by a handler becomes a generic 500. The exception itself
  // never reaches the response or the logs, only its type for diagnosis.
  app.onError((error, c) => {
    c.set('errorType', errorTypeOf(error));
    return errorResponse(c, 500, 'internal_error');
  });

  if (options.docs === true) {
    app.doc31('/openapi.json', openApiConfig);
    app.get('/docs', swaggerUI({ url: '/openapi.json' }));
  }

  return app;
}
