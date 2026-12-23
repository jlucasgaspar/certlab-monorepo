import { swaggerUI } from '@hono/swagger-ui';
import { OpenAPIHono } from '@hono/zod-openapi';
import { HTTPException } from 'hono/http-exception';
import { requestId } from 'hono/request-id';

import {
  clientErrorResponse,
  errorResponse,
  isClientErrorStatus,
} from './infrastructure/http/errors';
import {
  requestLogging,
  type PlatformIdsReader,
  type RequestLoggingVariables,
} from './infrastructure/http/request-logging';
import { errorTypeOf, normalizeThrownValues } from './infrastructure/http/thrown-values';
import { maskedValidationHook, withValidationHooks } from './infrastructure/http/validation';
import { createLogger, type Logger } from './infrastructure/observability/logger';
import { authCors, createAuthRoutes, type AuthMount } from './modules/auth/http/routes';
import { createHealthRoutes } from './modules/health/routes';
import { createMeRoutes } from './modules/me/routes';
import { openApiConfig } from './openapi';

export interface AppOptions {
  /** Serves `/openapi.json` and the Swagger UI at `/docs`. Local development only. */
  docs?: boolean;
  /** Where request logs go. Defaults to JSON lines on stdout. */
  logger?: Logger;
  /** Reads runtime identifiers (for example AWS request ids) to log next to the request id. */
  readPlatformIds?: PlatformIdsReader;
  /**
   * Better Auth, `GET /v1/me` and their CORS, when `AUTH_ENABLED` is `true`. Without it, `/auth/*`
   * and `/v1/me` have no route and no CORS, so every request there, a preflight included, answers
   * the 404.
   */
  auth?: AuthMount | undefined;
}

export interface AppEnv {
  Variables: RequestLoggingVariables & { requestId: string };
}

/**
 * The runtime independent Hono application. Entry points (Node, Lambda)
 * only adapt it to a runtime; nothing here depends on one.
 */
export function createApp(options: AppOptions = {}) {
  // Each route defined with `app.openapi` gets a validation hook bound to its own request schemas.
  // A route of a sub-app that skipped `withValidationHooks` falls back to the default hook, which
  // hides every path segment.
  const app = withValidationHooks(new OpenAPIHono<AppEnv>({ defaultHook: maskedValidationHook }));

  // Every request carries a request id (`X-Request-Id`): a valid incoming value is
  // kept, otherwise one is generated. It is also exposed as `c.get('requestId')`.
  app.use(requestId());
  app.use(requestLogging(options.logger ?? createLogger(), options.readPlatformIds));
  app.use(normalizeThrownValues);

  app.route('/', createHealthRoutes());
  if (options.auth !== undefined) {
    app.use('/v1/*', authCors(options.auth.trustedOrigins));
    app.route('/', createAuthRoutes(options.auth));
    app.route('/', createMeRoutes(options.auth));
  }
  app.notFound((c) => errorResponse(c, 404, 'not_found'));

  // An `HTTPException` with a 4xx status keeps its status with a stable code.
  // Any other error thrown by a handler, a 5xx `HTTPException` included, becomes a
  // generic 500. The exception itself never reaches the response or the logs,
  // only its type for diagnosis of the 500.
  app.onError((error, c) => {
    if (error instanceof HTTPException && isClientErrorStatus(error.status)) {
      return clientErrorResponse(c, error, error.status);
    }
    c.set('errorType', errorTypeOf(error));
    return errorResponse(c, 500, 'internal_error');
  });

  if (options.docs === true) {
    app.doc31('/openapi.json', openApiConfig);
    app.get('/docs', swaggerUI({ url: '/openapi.json' }));
  }

  return app;
}
