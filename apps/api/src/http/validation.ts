import type { ValidationFailedDetails } from '@certlab/contracts/errors';
import type { Context } from 'hono';
import type { ZodError } from 'zod';

import { errorResponse } from './errors';

/** A path segment is kept only when it looks like a schema key, so caller values stay out. */
const safeSegmentPattern = /^[A-Za-z0-9_-]{1,64}$/;

/** Upper bound of reported issues, so a huge invalid body yields a small response. */
const maxIssues = 20;

/**
 * Where each input failed and with which Zod issue code. Messages, received
 * values and extra issue fields (`keys`, `expected`) are left out, because
 * they can carry what the caller sent.
 */
export function validationDetails(error: ZodError): ValidationFailedDetails {
  return {
    issues: error.issues.slice(0, maxIssues).map((issue) => ({
      path: issue.path.map((segment) =>
        typeof segment === 'number' ||
        (typeof segment === 'string' && safeSegmentPattern.test(segment))
          ? segment
          : '*',
      ),
      code: issue.code,
    })),
  };
}

/**
 * Default hook of every OpenAPI route: an input that fails its Zod schema
 * answers 400 `validation_failed` in the shared envelope.
 */
export function validationHook(
  result: { success: true } | { success: false; error: ZodError },
  c: Context,
): Response | undefined {
  return result.success
    ? undefined
    : errorResponse(c, 400, 'validation_failed', validationDetails(result.error));
}
