import type { Context, MiddlewareHandler } from 'hono';
import { matchedRoutes } from 'hono/route';

import type { Logger } from '../observability/logger';

/** Platform identifiers of the runtime that invoked the app, for example from an AWS event. */
export interface PlatformIds {
  apiGatewayRequestId?: string;
  lambdaRequestId?: string;
}

export type PlatformIdsReader = (c: Context) => PlatformIds;

export interface RequestLoggingVariables {
  /** Child logger already bound to the request id, method, route and platform ids. */
  logger: Logger;
  /** Constructor name of the error behind a 500, the only error detail that is ever logged. */
  errorType?: string;
  /** The opaque user id of a valid session, set by the session check of application routes. */
  userId?: string;
}

/** Route label used when no route handler matched (the not-found case). */
export const unmatchedRoute = 'unmatched';

const platformIdPattern = /^[\w.:=-]{1,128}$/;

/** Accepts a platform id only when it is a short string of safe characters. */
export function safePlatformId(value: unknown): string | undefined {
  return typeof value === 'string' && platformIdPattern.test(value) ? value : undefined;
}

/**
 * The registered route pattern, for example `/items/:id`, never the request
 * path, so ids, query strings and other caller controlled values stay out of
 * the logs. Middleware (`ALL`) entries are skipped; no handler means 404.
 */
export function loggedRoute(c: Context): string {
  const handlers = matchedRoutes(c).filter((route) => route.method !== 'ALL');
  return handlers.at(-1)?.path ?? unmatchedRoute;
}

/**
 * Logs one line per request, after the response exists, with the request
 * id, method, route pattern, status and latency, plus the user id behind a
 * session check. Only those fields are logged: never headers, query string or body. Runs after `requestId()`.
 */
export function requestLogging(
  logger: Logger,
  readPlatformIds: PlatformIdsReader = () => ({}),
): MiddlewareHandler<{ Variables: RequestLoggingVariables & { requestId: string } }> {
  return async (c, next) => {
    const startedAt = performance.now();
    const requestId = c.get('requestId');
    const platformIds = readPlatformIds(c);

    // Handlers can log through `c.get('logger')` and stay correlated with the access line.
    c.set('logger', logger.child({ requestId, ...platformIds }));

    await next();

    // Hono turns a thrown error into the `onError` response, so a 500 arrives here as a response.
    const status = c.res.status;
    const level = status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info';
    const errorType = c.get('errorType');
    const userId = c.get('userId');

    logger[level](
      {
        requestId,
        ...platformIds,
        method: c.req.method,
        route: loggedRoute(c),
        status,
        durationMs: Math.round((performance.now() - startedAt) * 1000) / 1000,
        ...(errorType === undefined ? {} : { errorType }),
        ...(userId === undefined ? {} : { userId }),
      },
      'request completed',
    );
  };
}
