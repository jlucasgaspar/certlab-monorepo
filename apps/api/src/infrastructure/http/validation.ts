import type { ValidationFailedDetails } from '@certlab/contracts/errors';
import type { Hook, OpenAPIHono, RouteConfig } from '@hono/zod-openapi';
import type { ValidationTargets } from 'hono';
import type { ZodError } from 'zod';

import type { AppEnv } from '../../app';
import { errorResponse } from './errors';

type ValidationTarget = keyof ValidationTargets;

/** Upper bound of reported issues, so a huge invalid body yields a small response. */
const maxIssues = 20;

/** Segment that replaces a key or index that the schema does not declare at that position. */
const hiddenSegment = '*';

interface ZodNode {
  _zod: { def: Record<string, unknown> };
}

/**
 * A position whose schema this module cannot follow. Any path through it is
 * hidden from there on, even when another candidate declares the segment.
 */
const ambiguous = Symbol('ambiguous');

type Candidate = ZodNode | typeof ambiguous;

function isZodNode(value: unknown): value is ZodNode {
  return typeof value === 'object' && value !== null && '_zod' in value;
}

/** Wrappers whose inner schema validates the same position of the input. */
const wrapperTypes = new Set([
  'optional',
  'nullable',
  'default',
  'prefault',
  'nonoptional',
  'readonly',
  'catch',
  'success',
]);

/** Schemas that report issues only at their own position, never below it. */
const leafTypes = new Set([
  'string',
  'number',
  'int',
  'boolean',
  'bigint',
  'symbol',
  'null',
  'undefined',
  'void',
  'never',
  'any',
  'unknown',
  'date',
  'nan',
  'literal',
  'enum',
  'template_literal',
]);

/** Containers whose children `step` follows. */
const containerTypes = new Set(['object', 'record', 'array', 'tuple']);

/** A refinement (`refine`, `superRefine`, `check`) can report an issue at any path. */
function hasCustomCheck(def: Record<string, unknown>): boolean {
  return (
    Array.isArray(def.checks) &&
    def.checks.some((check: unknown) => !isZodNode(check) || check._zod.def.check === 'custom')
  );
}

/**
 * The schemas that can validate one position of the input: wrappers are
 * opened, a union contributes every option and a pipe both of its sides.
 * A schema that can report issues at paths this module cannot predict (a
 * refinement, a transform, an intersection, a map, a set, a custom type,
 * very deep nesting) contributes `ambiguous`.
 */
function expand(node: unknown, out: Candidate[] = [], depth = 0): Candidate[] {
  // One entry per distinct schema: options of a union that share a child schema would otherwise
  // multiply the candidates at every later path segment.
  const add = (candidate: Candidate) => {
    if (!out.includes(candidate)) out.push(candidate);
  };
  if (!isZodNode(node) || depth > 32) {
    add(ambiguous);
    return out;
  }
  const { def } = node._zod;
  const type = String(def.type);

  if (hasCustomCheck(def)) add(ambiguous);
  else if (wrapperTypes.has(type)) expand(def.innerType, out, depth + 1);
  else if (type === 'lazy') {
    // `innerType` is the getter result that Zod caches; calling `def.getter` again would build a
    // new schema each time and defeat the deduplication above.
    expand((node._zod as { innerType?: unknown }).innerType, out, depth + 1);
  } else if (type === 'union' && Array.isArray(def.options)) {
    for (const option of def.options) expand(option, out, depth + 1);
  } else if (type === 'pipe') {
    expand(def.in, out, depth + 1);
    expand(def.out, out, depth + 1);
  } else if (leafTypes.has(type) || containerTypes.has(type)) add(node);
  else add(ambiguous);
  return out;
}

/**
 * The next path segment as the schema declares it, and the schemas of the
 * position it leads to. A key stays only when every candidate schema is an
 * object that declares it, and an index only when every candidate is an
 * array or a tuple. A record key is hidden and the path continues into the
 * record values. Leaves cannot be on the path below their position, so they
 * are left out. Anything else, an `ambiguous` candidate included, hides the
 * segment and the rest of the path.
 */
function step(
  candidates: Candidate[],
  segment: PropertyKey,
): { segment: string | number; next: Candidate[] } | undefined {
  if (candidates.includes(ambiguous)) return undefined;
  const containers = (candidates as ZodNode[]).filter((node) =>
    containerTypes.has(String(node._zod.def.type)),
  );
  if (containers.length === 0) return undefined;
  const next: Candidate[] = [];

  if (typeof segment === 'string') {
    // A record key is caller input: hidden, while the path goes on into the value schema.
    if (containers.every((node) => node._zod.def.type === 'record')) {
      for (const node of containers) expand(node._zod.def.valueType, next);
      return { segment: hiddenSegment, next };
    }
    for (const node of containers) {
      const { def } = node._zod;
      const shape = def.type === 'object' ? def.shape : undefined;
      if (typeof shape !== 'object' || shape === null || !Object.hasOwn(shape, segment)) {
        return undefined;
      }
      expand((shape as Record<string, unknown>)[segment], next);
    }
    return { segment, next };
  }

  if (typeof segment === 'number') {
    for (const node of containers) {
      const { def } = node._zod;
      if (def.type === 'array') expand(def.element, next);
      else if (def.type === 'tuple' && Array.isArray(def.items)) {
        expand(segment < def.items.length ? def.items[segment] : def.rest, next);
      } else return undefined;
    }
    return { segment, next };
  }

  return undefined;
}

function sanitizePath(path: readonly PropertyKey[], root: Candidate[]): (string | number)[] {
  const sanitized: (string | number)[] = [];
  let candidates: Candidate[] | undefined = root;

  for (const segment of path) {
    const moved: ReturnType<typeof step> =
      candidates === undefined ? undefined : step(candidates, segment);
    sanitized.push(moved === undefined ? hiddenSegment : moved.segment);
    candidates = moved?.next;
  }
  return sanitized;
}

interface RouteRequest {
  body?: { content?: Record<string, { schema?: unknown }> };
  query?: unknown;
  params?: unknown;
  headers?: unknown;
  cookies?: unknown;
}

// The media type checks of @hono/zod-openapi 1.6.3 (not exported), which decide whether a body
// schema gets a `json` or a `form` validator. Keep them in sync when the package is upgraded.
function isJsonMediaType(mediaType: string): boolean {
  return /^application\/([a-z-.]+\+)?json/i.test(mediaType);
}

function isFormMediaType(mediaType: string): boolean {
  const lower = mediaType.toLowerCase();
  return (
    lower.startsWith('multipart/form-data') || lower.startsWith('application/x-www-form-urlencoded')
  );
}

/**
 * The schemas the validators of `target` use for this route request. When a
 * route has several body schemas for one target, each is a candidate; an
 * unknown route makes every path hidden.
 */
function targetSchemas(request: RouteRequest | undefined, target: ValidationTarget): Candidate[] {
  if (request === undefined) return [ambiguous];
  const content = Object.entries(request.body?.content ?? {});
  const roots: unknown[] = {
    json: content.filter(([type]) => isJsonMediaType(type)).map(([, media]) => media.schema),
    form: content.filter(([type]) => isFormMediaType(type)).map(([, media]) => media.schema),
    query: [request.query],
    param: [request.params],
    header: [request.headers],
    cookie: [request.cookies],
  }[target];

  if (roots.length === 0) return [ambiguous];
  return roots.flatMap((root) => expand(root));
}

/**
 * Where each input failed and with which Zod issue code. Each path segment is
 * checked against the schema of the failing input at that position; see
 * `step`. Messages, received values and extra issue fields (`keys`,
 * `expected`) are left out, because they can carry what the caller sent.
 */
function validationDetails(error: ZodError, root: Candidate[]): ValidationFailedDetails {
  return {
    issues: error.issues.slice(0, maxIssues).map((issue) => ({
      path: sanitizePath(issue.path, root),
      code: issue.code,
    })),
  };
}

/**
 * The validation hook of one route, bound to its own request schemas: an
 * input that fails answers 400 `validation_failed` in the shared envelope.
 */
function requestValidationHook(
  request: RouteRequest | undefined,
): Hook<unknown, AppEnv, string, Response | undefined> {
  return (result, c) =>
    result.success
      ? undefined
      : errorResponse(
          c,
          400,
          'validation_failed',
          validationDetails(result.error, targetSchemas(request, result.target)),
        );
}

/**
 * Default hook for a route registered without `withValidationHooks`: its
 * schema is unknown here, so every path segment is hidden.
 */
export const maskedValidationHook = requestValidationHook(undefined);

/**
 * Makes `app.openapi` give each route a validation hook bound to the request
 * schemas of that route, so the sanitizer never has to guess which route ran
 * (overlapping patterns, `hide: true`, routes registered twice). A hook passed
 * explicitly to `openapi` is kept. Apply it to every OpenAPIHono that defines
 * routes.
 */
export function withValidationHooks<App extends OpenAPIHono<AppEnv> | OpenAPIHono>(app: App): App {
  const openapi = app.openapi as (route: RouteConfig, handler: unknown, hook?: unknown) => App;
  const bound = (route: RouteConfig, handler: unknown, hook?: unknown): App =>
    openapi(
      route,
      handler,
      hook ?? requestValidationHook(route.request as RouteRequest | undefined),
    );
  app.openapi = bound as unknown as App['openapi'];
  return app;
}
