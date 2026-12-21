import type { MiddlewareHandler } from 'hono';

/**
 * Hono calls `onError` only for `Error` instances. Anything else a handler
 * throws (a string, an object, `null`) would escape the app: no envelope, no
 * log line, and a rejected Lambda invocation. This middleware wraps such a
 * value in a new `Error` that carries none of the thrown value, so the
 * sanitized 500 path handles it. Register it inside `requestLogging`.
 */
export const normalizeThrownValues: MiddlewareHandler = async (_c, next) => {
  try {
    await next();
  } catch (thrown) {
    throw thrown instanceof Error ? thrown : new Error('A non-error value was thrown.');
  }
};

/** An error type safe to log: a word of 1 to 64 characters. */
export const safeTypePattern = /^\w{1,64}$/;

/**
 * The class name of an error, for the `errorType` log field. It uses the
 * constructor, not the `name` property, because `name` can be set from
 * caller input. Unusual values fall back to `Error`.
 */
export function errorTypeOf(error: unknown): string {
  const type: unknown = error instanceof Error ? error.constructor.name : undefined;
  return typeof type === 'string' && safeTypePattern.test(type) ? type : 'Error';
}
