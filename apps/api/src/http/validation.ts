import type { ValidationFailedDetails } from '@certlab/contracts/errors';
import type { Hook, OpenAPIHono } from '@hono/zod-openapi';
import type { ValidationTargets } from 'hono';
import type { ZodError } from 'zod';

import type { AppEnv } from '../app';
import { errorResponse } from './errors';
import { loggedRoute } from './request-logging';

type Registry = OpenAPIHono['openAPIRegistry'];
type ValidationTarget = keyof ValidationTargets;

/** Upper bound of reported issues, so a huge invalid body yields a small response. */
const maxIssues = 20;

/** Segment that replaces a key or index that the schema does not declare at that position. */
const hiddenSegment = '*';

interface ZodNode {
  _zod: { def: Record<string, unknown> };
}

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

/**
 * The schemas that can validate one position of the input: wrappers are
 * opened, a union contributes every option and a pipe both of its sides.
 */
function expand(node: unknown, out: ZodNode[] = [], depth = 0): ZodNode[] {
  if (!isZodNode(node) || depth > 32) return out;
  const { def } = node._zod;
  const type = def.type;

  if (typeof type === 'string' && wrapperTypes.has(type))
    return expand(def.innerType, out, depth + 1);
  if (type === 'lazy' && typeof def.getter === 'function') {
    return expand((def.getter as () => unknown)(), out, depth + 1);
  }
  if (type === 'union' && Array.isArray(def.options)) {
    for (const option of def.options) expand(option, out, depth + 1);
    return out;
  }
  if (type === 'pipe') {
    expand(def.in, out, depth + 1);
    expand(def.out, out, depth + 1);
    return out;
  }
  out.push(node);
  return out;
}

/** Schemas that have children: only these can be on the path of a nested issue. */
const containerTypes = new Set([
  'object',
  'record',
  'array',
  'tuple',
  'map',
  'set',
  'intersection',
]);

/**
 * The next path segment as the schema declares it, and the schemas of the
 * position it leads to. A key stays only when every candidate schema is an
 * object that declares it, and an index only when every candidate is an
 * array or a tuple. A record key is hidden and the path continues into the
 * record values. Anything else (a key that only another branch declares, a
 * schema this function does not open) is hidden, together with the rest.
 */
function step(
  candidates: ZodNode[],
  segment: PropertyKey,
): { segment: string | number; next: ZodNode[] } | undefined {
  const containers = candidates.filter((node) => containerTypes.has(String(node._zod.def.type)));
  if (containers.length === 0) return undefined;
  const next: ZodNode[] = [];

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

function sanitizePath(path: readonly PropertyKey[], root: ZodNode[]): (string | number)[] {
  const sanitized: (string | number)[] = [];
  let candidates: ZodNode[] | undefined = root;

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

const formContentTypes = ['multipart/form-data', 'application/x-www-form-urlencoded'];

/** The schemas the validator of `target` used for this route request. */
function targetSchemas(request: RouteRequest | undefined, target: ValidationTarget): ZodNode[] {
  if (request === undefined) return [];
  const content = Object.entries(request.body?.content ?? {});
  const roots: unknown[] = {
    json: content.filter(([type]) => /\bjson\b/.test(type)).map(([, media]) => media.schema),
    form: content
      .filter(([type]) => formContentTypes.includes(type))
      .map(([, media]) => media.schema),
    query: [request.query],
    param: [request.params],
    header: [request.headers],
    cookie: [request.cookies],
  }[target];

  return roots.flatMap((root) => expand(root));
}

/** OpenAPI path of a Hono route pattern: `/items/:id` becomes `/items/{id}`. */
function openApiPath(routePattern: string): string {
  return routePattern.replaceAll(/:(\w+)(\{[^}]*\})?/g, '{$1}');
}

/**
 * The request config of every registered route, by method and OpenAPI path,
 * rebuilt only when routes were added since the last call.
 */
function routeRequestsOf(getRegistry: () => Registry): () => ReadonlyMap<string, RouteRequest> {
  let cached: { definitions: number; requests: Map<string, RouteRequest> } | undefined;

  return () => {
    const { definitions } = getRegistry();
    if (cached?.definitions !== definitions.length) {
      const requests = new Map<string, RouteRequest>();
      for (const definition of definitions) {
        if (definition.type !== 'route') continue;
        const { method, path, request } = definition.route;
        requests.set(`${method.toUpperCase()} ${path}`, request as RouteRequest);
      }
      cached = { definitions: definitions.length, requests };
    }
    return cached.requests;
  };
}

/**
 * Where each input failed and with which Zod issue code. Each path segment is
 * checked against the schema of the failing input at that position; see
 * `step`. Messages, received values and extra issue fields (`keys`,
 * `expected`) are left out, because they can carry what the caller sent.
 */
function validationDetails(error: ZodError, root: ZodNode[]): ValidationFailedDetails {
  return {
    issues: error.issues.slice(0, maxIssues).map((issue) => ({
      path: sanitizePath(issue.path, root),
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
  const routeRequests = routeRequestsOf(getRegistry);

  return (result, c) => {
    if (result.success) return undefined;
    const request = routeRequests().get(`${c.req.method} ${openApiPath(loggedRoute(c))}`);
    const root = targetSchemas(request, result.target);
    return errorResponse(c, 400, 'validation_failed', validationDetails(result.error, root));
  };
}
