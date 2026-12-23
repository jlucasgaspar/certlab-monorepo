import {
  errorEnvelopeSchema,
  validationFailedDetailsSchema,
  type ErrorCode,
  type ErrorEnvelope,
} from '@certlab/contracts/errors';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { describe, expect, expectTypeOf, it } from 'vitest';

import { createApp } from '../src/app';
import { errorMessages } from '../src/infrastructure/http/errors';
import { captureLogs } from './helpers/log-capture';

const itemRoute = createRoute({
  method: 'post',
  path: '/items',
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({ name: z.string().min(1), count: z.number().int() }),
        },
      },
    },
  },
  responses: { 201: { description: 'Created.' } },
});

const labelsRoute = createRoute({
  method: 'post',
  path: '/labels',
  request: {
    query: z.object({ page: z.coerce.number().int() }),
    body: {
      content: {
        'application/json': {
          schema: z.object({
            labels: z.record(z.string(), z.object({ weight: z.number() })),
            tags: z.array(z.string()),
            pair: z.tuple([z.string()], z.number()).optional(),
            meta: z.object({ author: z.string() }).optional(),
          }),
        },
      },
    },
  },
  responses: { 201: { description: 'Created.' } },
});

const ambiguityRoute = createRoute({
  method: 'post',
  path: '/ambiguity',
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.discriminatedUnion('kind', [
            z.object({ kind: z.literal('plain'), count: z.number() }),
            // A refinement can report an issue at any path, so this branch makes `count` ambiguous.
            z
              .object({ kind: z.literal('refined'), count: z.number() })
              .refine(() => true, { path: ['count'] }),
          ]),
        },
      },
    },
  },
  responses: { 201: { description: 'Created.' } },
});

const passwordRoute = createRoute({
  method: 'post',
  path: '/passwords',
  request: {
    body: {
      content: {
        'application/json': {
          schema: z
            .object({ password: z.string(), confirm: z.string() })
            .refine((value) => value.password === value.confirm, { path: ['confirm'] }),
        },
      },
    },
  },
  responses: { 201: { description: 'Created.' } },
});

const vendorRoute = createRoute({
  method: 'post',
  path: '/vendor',
  request: {
    body: {
      content: { 'application/vnd.certlab+JSON': { schema: z.object({ count: z.number() }) } },
    },
  },
  responses: { 201: { description: 'Created.' } },
});

function setup() {
  const logs = captureLogs();
  const app = createApp({ logger: logs.logger });

  app.get('/throw/:status', (c) => {
    throw new HTTPException(Number(c.req.param('status')) as ContentfulStatusCode);
  });
  app.get('/plain-error', () => {
    throw new Error('SENTINEL_PLAIN_ERROR');
  });
  app.get('/with-headers/:status', (c) => {
    throw new HTTPException(Number(c.req.param('status')) as ContentfulStatusCode, {
      message: 'SENTINEL_EXCEPTION_MESSAGE',
      res: new Response('SENTINEL_CUSTOM_BODY', {
        headers: {
          'Retry-After': '120',
          'WWW-Authenticate': 'Bearer realm="certlab"',
          Allow: 'GET, HEAD',
          'X-Custom': 'SENTINEL_CUSTOM_HEADER',
          'Set-Cookie': 'sid=SENTINEL_CUSTOM_COOKIE',
        },
      }),
    });
  });
  app.openapi(itemRoute, (c) => c.body(null, 201));
  app.openapi(labelsRoute, (c) => c.body(null, 201));
  app.openapi(ambiguityRoute, (c) => c.body(null, 201));
  app.openapi(passwordRoute, (c) => c.body(null, 201));
  app.openapi(vendorRoute, (c) => c.body(null, 201));

  return { app, logs };
}

/**
 * The `details.issues` exactly as the API sent them, unparsed, so `toEqual`
 * also fails on an extra field. It also checks that clients can parse them.
 */
function wireIssues(body: ErrorEnvelope): { path: unknown; code: unknown }[] {
  expect(validationFailedDetailsSchema.safeParse(body.error.details).success).toBe(true);
  expect(Object.keys(body.error.details ?? {})).toEqual(['issues']);
  return (body.error.details as { issues: { path: unknown; code: unknown }[] }).issues;
}

async function readEnvelope(response: Response) {
  return errorEnvelopeSchema.parse(await response.json());
}

describe('HTTPException 401', () => {
  it('keeps the status with the unauthorized code and the logged request id', async () => {
    const { app, logs } = setup();

    const response = await app.request('/throw/401');
    const id = response.headers.get('X-Request-ID');

    expect(response.status).toBe(401);
    expect(response.headers.get('Content-Type')).toContain('application/json');
    expect(await readEnvelope(response)).toEqual({
      error: { code: 'unauthorized', message: 'Authentication is required.' },
    });
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(logs.lines()).toHaveLength(1);
    expect(logs.lines()[0]).toMatchObject({ level: 'warn', requestId: id, status: 401 });
  });
});

describe('4xx status table', () => {
  it.each([
    [400, 'bad_request'],
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [409, 'conflict'],
    [413, 'payload_too_large'],
    [422, 'unprocessable'],
    [429, 'rate_limited'],
    [418, 'request_failed'],
    [405, 'request_failed'],
  ])('HTTPException(%i) answers %s with the same status', async (status, code) => {
    const { app, logs } = setup();

    const response = await app.request(`/throw/${String(status)}`);

    expect(response.status).toBe(status);
    expect((await readEnvelope(response)).error.code).toBe(code);
    expect(logs.lines()[0]).toMatchObject({ level: 'warn', status });
    expect(logs.lines()[0]).not.toHaveProperty('errorType');
  });
});

describe('language of a 4xx', () => {
  it.each([
    [undefined, 'en', 'Authentication is required.'],
    ['en-US', 'en', 'Authentication is required.'],
    ['pt-BR', 'pt-BR', 'É preciso se autenticar.'],
    ['pt-BR,pt;q=0.9,en;q=0.8', 'pt-BR', 'É preciso se autenticar.'],
    ['fr-FR', 'en', 'Authentication is required.'],
  ])('negotiates Accept-Language %j', async (acceptLanguage, language, message) => {
    const { app } = setup();

    const response = await app.request('/throw/401', {
      headers: acceptLanguage === undefined ? {} : { 'Accept-Language': acceptLanguage },
    });

    expect(response.headers.get('Content-Language')).toBe(language);
    expect(response.headers.get('Vary')).toBe('Accept-Language');
    expect((await readEnvelope(response)).error).toEqual({ code: 'unauthorized', message });
  });

  it('keeps the code and the request id independent of the language', async () => {
    const { app } = setup();
    const headers = { 'X-Request-ID': 'lang-check-1' };

    const en = await app.request('/throw/403', { headers });
    const pt = await app.request('/throw/403', {
      headers: { ...headers, 'Accept-Language': 'pt-BR' },
    });

    expect(en.headers.get('X-Request-ID')).toBe('lang-check-1');
    expect(pt.headers.get('X-Request-ID')).toBe('lang-check-1');
    const [enBody, ptBody] = [await readEnvelope(en), await readEnvelope(pt)];
    expect(ptBody.error.code).toBe(enBody.error.code);
    expect(ptBody.error.message).not.toBe(enBody.error.message);
  });
});

describe('custom HTTPException response', () => {
  it.each([
    [403, 'forbidden'],
    [401, 'unauthorized'],
    [405, 'request_failed'],
    [429, 'rate_limited'],
  ])(
    'keeps the message, body and other headers of a %i out of the response and logs',
    async (status, code) => {
      const { app, logs } = setup();

      const response = await app.request(`/with-headers/${String(status)}`);
      const text = await response.text();

      expect(response.status).toBe(status);
      expect(errorEnvelopeSchema.parse(JSON.parse(text)).error.code).toBe(code);
      for (const sentinel of [
        'SENTINEL_EXCEPTION_MESSAGE',
        'SENTINEL_CUSTOM_BODY',
        'SENTINEL_CUSTOM_HEADER',
        'SENTINEL_CUSTOM_COOKIE',
      ]) {
        expect(text).not.toContain(sentinel);
        expect(logs.raw()).not.toContain(sentinel);
      }
      expect(response.headers.get('X-Custom')).toBeNull();
      expect(response.headers.get('Set-Cookie')).toBeNull();
    },
  );

  it.each([
    [403, null, null, null],
    [401, null, 'Bearer realm="certlab"', null],
    [405, null, null, 'GET, HEAD'],
    [429, '120', null, null],
  ])(
    'a %i keeps Retry-After %j, WWW-Authenticate %j and Allow %j only',
    async (status, retryAfter, wwwAuthenticate, allow) => {
      const { app } = setup();

      const response = await app.request(`/with-headers/${String(status)}`);

      expect(response.headers.get('Retry-After')).toBe(retryAfter);
      expect(response.headers.get('WWW-Authenticate')).toBe(wwwAuthenticate);
      expect(response.headers.get('Allow')).toBe(allow);
      expect(response.headers.get('X-Custom')).toBeNull();
    },
  );

  it.each([401, 405, 429])('adds no header to a %i that provides none', async (status) => {
    const { app } = setup();

    const response = await app.request(`/throw/${String(status)}`);

    expect(response.headers.get('Retry-After')).toBeNull();
    expect(response.headers.get('WWW-Authenticate')).toBeNull();
    expect(response.headers.get('Allow')).toBeNull();
  });
});

describe('5xx', () => {
  it.each([
    ['HTTPException(503)', '/throw/503', 'HTTPException'],
    ['HTTPException(500)', '/throw/500', 'HTTPException'],
    ['Error', '/plain-error', 'Error'],
  ])('%s answers the generic 500 and logs at error level', async (_name, path, errorType) => {
    const { app, logs } = setup();

    const response = await app.request(path, { headers: { 'Accept-Language': 'pt-BR' } });
    const text = await response.text();

    expect(response.status).toBe(500);
    expect(errorEnvelopeSchema.parse(JSON.parse(text))).toEqual({
      error: { code: 'internal_error', message: 'Ocorreu um erro inesperado.' },
    });
    expect(text).not.toContain('SENTINEL');
    expect(logs.lines()[0]).toMatchObject({
      level: 'error',
      requestId: response.headers.get('X-Request-ID'),
      status: 500,
      errorType,
    });
    expect(logs.raw()).not.toContain('SENTINEL');
  });
});

describe('OpenAPI input validation', () => {
  it('answers 400 validation_failed with paths and codes only', async () => {
    const { app, logs } = setup();

    const response = await app.request('/items', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept-Language': 'pt-BR' },
      body: JSON.stringify({ name: '', count: 'SENTINEL_SUBMITTED_VALUE' }),
    });
    const text = await response.text();
    const body = errorEnvelopeSchema.parse(JSON.parse(text));

    expect(response.status).toBe(400);
    expect(response.headers.get('Content-Language')).toBe('pt-BR');
    expect(body.error.code).toBe('validation_failed');
    expect(body.error.message).toBe('Os dados da requisição não passaram na validação.');
    expect(wireIssues(body)).toEqual([
      { path: ['name'], code: 'too_small' },
      { path: ['count'], code: 'invalid_type' },
    ]);
    expect(text).not.toContain('SENTINEL_SUBMITTED_VALUE');
    expect(logs.lines()[0]).toMatchObject({
      level: 'warn',
      requestId: response.headers.get('X-Request-ID'),
      route: '/items',
      status: 400,
    });
    expect(logs.raw()).not.toContain('SENTINEL_SUBMITTED_VALUE');
  });

  it('answers 415 request_failed for a Content-Type that the route does not declare', async () => {
    const { app } = setup();

    const response = await app.request('/items', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'SENTINEL_PLAIN_BODY',
    });
    const text = await response.text();

    expect(response.status).toBe(415);
    expect(errorEnvelopeSchema.parse(JSON.parse(text)).error.code).toBe('request_failed');
    expect(text).not.toContain('SENTINEL_PLAIN_BODY');
  });

  it('keeps one candidate per schema, so a deep recursive union stays fast', async () => {
    const { app } = setup();
    // Both options lead to the same child schema; without deduplication the candidates double at
    // every level, 2^40 here.
    const node: z.ZodType = z.lazy(() =>
      z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('a'), next: node.optional() }),
        z.object({ kind: z.literal('b'), next: node.optional() }),
      ]),
    );
    app.openapi(
      createRoute({
        method: 'post',
        path: '/tree',
        request: { body: { content: { 'application/json': { schema: node } } } },
        responses: { 201: { description: 'Created.' } },
      }),
      (c) => c.body(null, 201),
    );
    let input: unknown = 'x';
    for (let level = 0; level < 40; level += 1) input = { kind: 'a', next: input };

    const startedAt = performance.now();
    const response = await app.request('/tree', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    const body = errorEnvelopeSchema.parse(await response.json());

    expect(performance.now() - startedAt).toBeLessThan(1000);
    expect(wireIssues(body).map((issue) => issue.path)).toEqual([Array(40).fill('next')]);
  });

  it('answers 400 bad_request for a body that is not JSON', async () => {
    const { app, logs } = setup();

    const response = await app.request('/items', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"name": SENTINEL_MALFORMED',
    });
    const text = await response.text();

    expect(response.status).toBe(400);
    expect(errorEnvelopeSchema.parse(JSON.parse(text)).error.code).toBe('bad_request');
    expect(text).not.toContain('SENTINEL_MALFORMED');
    expect(logs.raw()).not.toContain('SENTINEL_MALFORMED');
  });

  it('hides the record keys the caller sent and keeps declared keys and indexes', async () => {
    const { app, logs } = setup();

    const response = await app.request('/labels?page=1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        labels: { SENTINEL_RECORD_KEY: { weight: 'SENTINEL_RECORD_VALUE' } },
        tags: ['ok', 7],
      }),
    });
    const text = await response.text();
    const body = errorEnvelopeSchema.parse(JSON.parse(text));

    expect(response.status).toBe(400);
    expect(wireIssues(body)).toEqual([
      { path: ['labels', '*', 'weight'], code: 'invalid_type' },
      { path: ['tags', 1], code: 'invalid_type' },
    ]);
    for (const sentinel of ['SENTINEL_RECORD_KEY', 'SENTINEL_RECORD_VALUE']) {
      expect(text).not.toContain(sentinel);
      expect(logs.raw()).not.toContain(sentinel);
    }
  });

  it('hides a record key that collides with a key declared elsewhere', async () => {
    const { app } = setup();

    // `labels` and `weight` are declared in this body, `name` and `count` by POST /items,
    // `page` by this route's query and `author` by a sibling object: none is declared at
    // the position of a record key, so each one is caller input there.
    const response = await app.request('/labels?page=1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        labels: Object.fromEntries(
          ['labels', 'weight', 'name', 'count', 'page', 'author'].map((key) => [
            key,
            { weight: 'x' },
          ]),
        ),
        tags: [],
      }),
    });
    const body = errorEnvelopeSchema.parse(await response.json());

    expect(response.status).toBe(400);
    expect(wireIssues(body)).toEqual(
      Array.from({ length: 6 }, () => ({ path: ['labels', '*', 'weight'], code: 'invalid_type' })),
    );
  });

  it('keeps indexes of tuples and arrays and keys declared at their position', async () => {
    const { app } = setup();

    const response = await app.request('/labels?page=1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ labels: {}, tags: [], pair: ['a', 1, 'x'], meta: { author: 1 } }),
    });
    const body = errorEnvelopeSchema.parse(await response.json());

    expect(wireIssues(body)).toEqual([
      { path: ['pair', 2], code: 'invalid_type' },
      { path: ['meta', 'author'], code: 'invalid_type' },
    ]);
  });

  it.each([
    ['a branch with a refinement', '/ambiguity', { kind: 'plain', count: 'x' }, [['*']]],
    [
      'a refinement that picks its own path',
      '/passwords',
      { password: 'a', confirm: 'b' },
      [['*']],
    ],
  ])('hides the path when %s makes it ambiguous', async (_name, path, input, paths) => {
    const { app } = setup();

    const response = await app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    const body = errorEnvelopeSchema.parse(await response.json());

    expect(response.status).toBe(400);
    expect(wireIssues(body).map((issue) => issue.path)).toEqual(paths);
  });

  it('follows the body schema of a media type that Hono matches without regard to case', async () => {
    const { app } = setup();

    const response = await app.request('/vendor', {
      method: 'POST',
      headers: { 'Content-Type': 'application/vnd.certlab+json; charset=utf-8' },
      body: JSON.stringify({ count: 'x' }),
    });
    const body = errorEnvelopeSchema.parse(await response.json());

    expect(response.status).toBe(400);
    expect(wireIssues(body)).toEqual([{ path: ['count'], code: 'invalid_type' }]);
  });

  it('uses the schema of the route whose validator ran, not of an overlapping route', async () => {
    const { app } = setup();
    const labels = (value: z.ZodType) =>
      createRoute({
        method: 'post',
        path: '/overlap/{id}',
        request: {
          body: { content: { 'application/json': { schema: z.object({ labels: value }) } } },
        },
        responses: { 201: { description: 'Created.' } },
      });
    // Registered first, so its validator runs for /overlap/fixed too: `labels` is a record here.
    app.openapi(labels(z.record(z.string(), z.object({ weight: z.number() }))), (c) =>
      c.body(null, 201),
    );
    app.openapi(
      { ...labels(z.object({ secret: z.object({ weight: z.number() }) })), path: '/overlap/fixed' },
      (c) => c.body(null, 201),
    );

    const response = await app.request('/overlap/fixed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ labels: { secret: { weight: 'x' } } }),
    });
    const body = errorEnvelopeSchema.parse(await response.json());

    expect(wireIssues(body)).toEqual([{ path: ['labels', '*', 'weight'], code: 'invalid_type' }]);
  });

  it('uses the schema of a hidden route even when a visible route has the same path', async () => {
    const { app } = setup();
    const route = (schema: z.ZodType, hide: boolean) => ({
      ...createRoute({
        method: 'post',
        path: '/hidden',
        request: { body: { content: { 'application/json': { schema } } } },
        responses: { 201: { description: 'Created.' } },
      }),
      hide,
    });
    // The hidden route is not in the OpenAPI registry, and its validator runs first.
    app.openapi(
      route(z.object({ labels: z.record(z.string(), z.object({ weight: z.number() })) }), true),
      (c) => c.body(null, 201),
    );
    app.openapi(
      route(z.object({ labels: z.object({ secret: z.object({ weight: z.number() }) }) }), false),
      (c) => c.body(null, 201),
    );

    const response = await app.request('/hidden', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ labels: { secret: { weight: 'x' } } }),
    });
    const body = errorEnvelopeSchema.parse(await response.json());

    expect(wireIssues(body)).toEqual([{ path: ['labels', '*', 'weight'], code: 'invalid_type' }]);
  });

  it('hides every segment for a route of a sub-app without bound hooks', async () => {
    const { app } = setup();
    const plain = new OpenAPIHono().openapi(
      createRoute({
        method: 'post',
        path: '/plain',
        request: {
          body: { content: { 'application/json': { schema: z.object({ name: z.string() }) } } },
        },
        responses: { 201: { description: 'Created.' } },
      }),
      (c) => c.body(null, 201),
    );
    app.route('/', plain);

    const response = await app.request('/plain', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 1 }),
    });
    const body = errorEnvelopeSchema.parse(await response.json());

    expect(response.status).toBe(400);
    expect(body.error.code).toBe('validation_failed');
    expect(wireIssues(body)).toEqual([{ path: ['*'], code: 'invalid_type' }]);
  });

  it('answers validation_failed for an invalid query parameter', async () => {
    const { app } = setup();

    const response = await app.request('/labels?page=SENTINEL_QUERY_VALUE', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ labels: {}, tags: [] }),
    });
    const text = await response.text();
    const body = errorEnvelopeSchema.parse(JSON.parse(text));

    expect(response.status).toBe(400);
    expect(wireIssues(body)).toEqual([{ path: ['page'], code: 'invalid_type' }]);
    expect(text).not.toContain('SENTINEL_QUERY_VALUE');
  });

  it('accepts a valid body', async () => {
    const { app } = setup();

    const response = await app.request('/items', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ok', count: 1 }),
    });

    expect(response.status).toBe(201);
  });
});

describe('error code contract', () => {
  it('has a message for each shared code, and no other', () => {
    // Checked by the typecheck: it fails when the API codes diverge from the contract.
    expectTypeOf<keyof typeof errorMessages>().toEqualTypeOf<ErrorCode>();
  });
});
