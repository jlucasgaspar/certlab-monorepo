import type { ValidationFailedDetails } from '@certlab/contracts/errors';
import type { Hook, OpenAPIHono } from '@hono/zod-openapi';
import type { ZodError } from 'zod';

import type { AppEnv } from '../app';
import { errorResponse } from './errors';

type Registry = OpenAPIHono['openAPIRegistry'];

/** Upper bound of reported issues, so a huge invalid body yields a small response. */
const maxIssues = 20;

/** Segment that replaces a path key the schemas do not declare, such as a record key. */
const hiddenSegment = '*';

interface ZodNode {
  _zod: { def: Record<string, unknown> };
}

function isZodNode(value: unknown): value is ZodNode {
  return typeof value === 'object' && value !== null && '_zod' in value;
}

/**
 * Adds every object key declared anywhere in `value`: a Zod schema, or the
 * plain objects and arrays of a route request config that hold schemas.
 * Keys of records and maps come from the caller, so they are never added.
 */
function collectDeclaredKeys(value: unknown, keys: Set<string>, seen: Set<object>): void {
  if (typeof value !== 'object' || value === null || seen.has(value)) return;
  seen.add(value);

  if (isZodNode(value)) {
    const { def } = value._zod;
    const shape = def.type === 'object' ? def.shape : undefined;
    if (typeof shape === 'object' && shape !== null) {
      for (const [key, child] of Object.entries(shape)) {
        keys.add(key);
        collectDeclaredKeys(child, keys, seen);
      }
    }
    // Wrappers and containers (optional, array, union, pipe, record values...) hold their schemas in `def`.
    for (const child of Object.values(def)) {
      if (isZodNode(child) || Array.isArray(child)) collectDeclaredKeys(child, keys, seen);
    }
    return;
  }

  for (const child of Object.values(value)) collectDeclaredKeys(child, keys, seen);
}

/**
 * The object keys declared by the request schemas of every registered route,
 * recomputed only when routes were added since the last call.
 */
function declaredKeysOf(getRegistry: () => Registry): () => ReadonlySet<string> {
  let cached: { definitions: number; keys: Set<string> } | undefined;

  return () => {
    const { definitions } = getRegistry();
    if (cached?.definitions !== definitions.length) {
      const keys = new Set<string>();
      const seen = new Set<object>();
      for (const definition of definitions) {
        if (definition.type === 'route') collectDeclaredKeys(definition.route.request, keys, seen);
      }
      cached = { definitions: definitions.length, keys };
    }
    return cached.keys;
  };
}

/**
 * Where each input failed and with which Zod issue code. A path keeps array
 * indexes and the keys the schemas declare; any other key (a record key, for
 * example) is caller input and becomes `*`. Messages, received values and
 * extra issue fields (`keys`, `expected`) are left out for the same reason.
 */
function validationDetails(
  error: ZodError,
  declared: ReadonlySet<string>,
): ValidationFailedDetails {
  return {
    issues: error.issues.slice(0, maxIssues).map((issue) => ({
      path: issue.path.map((segment) =>
        typeof segment === 'number' || (typeof segment === 'string' && declared.has(segment))
          ? segment
          : hiddenSegment,
      ),
      code: issue.code,
    })),
  };
}

/**
 * Default hook of every OpenAPI route of the app: an input that fails its Zod
 * schema answers 400 `validation_failed` in the shared envelope.
 */
export function createValidationHook(
  getRegistry: () => Registry,
): Hook<unknown, AppEnv, string, Response | undefined> {
  const declaredKeys = declaredKeysOf(getRegistry);

  return (result, c) =>
    result.success
      ? undefined
      : errorResponse(c, 400, 'validation_failed', validationDetails(result.error, declaredKeys()));
}
