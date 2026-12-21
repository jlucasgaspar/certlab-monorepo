import { errorEnvelopeSchema } from '@certlab/contracts/errors';
import { healthResponseSchema } from '@certlab/contracts/health';
import { handle } from '@hono/aws-lambda';
import type { Context } from 'aws-lambda';
import { describe, expect, it } from 'vitest';

import { createApp } from '../src/app';
import { createHandler, handler } from '../src/lambda';
import { httpApiEvent } from './fixtures/http-api-v2-event';
import { captureLogs } from './helpers/log-capture';
import { stubSession } from './helpers/auth-harness';

const context = {} as Context;

describe('Lambda adapter', () => {
  it('answers GET /health from an HTTP API payload 2.0 event', async () => {
    const result = await handler(httpApiEvent('/health'), context);

    expect(result.statusCode).toBe(200);
    expect(result.headers['content-type']).toContain('application/json');
    expect(healthResponseSchema.parse(JSON.parse(result.body))).toEqual({ status: 'ok' });
  });

  it('answers an unknown route with the localized 404 envelope', async () => {
    const result = await handler(httpApiEvent('/missing', { 'accept-language': 'pt-BR' }), context);

    expect(result.statusCode).toBe(404);
    expect(result.headers['content-language']).toBe('pt-BR');
    expect(errorEnvelopeSchema.parse(JSON.parse(result.body)).error.code).toBe('not_found');
  });

  it('carries a request id on success and on error responses', async () => {
    for (const path of ['/health', '/missing']) {
      const result = await handler(httpApiEvent(path), context);
      expect(result.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  it('keeps a valid incoming request id', async () => {
    const result = await handler(httpApiEvent('/health', { 'x-request-id': 'abc-123' }), context);

    expect(result.headers['x-request-id']).toBe('abc-123');
  });
});

describe('Lambda adapter logging', () => {
  const lambdaContext = { awsRequestId: 'lambda-invocation-id' } as Context;

  it('correlates the response id with the API Gateway and Lambda ids in one log line', async () => {
    const logs = captureLogs();
    const result = await createHandler(logs.logger)(httpApiEvent('/health'), lambdaContext);

    expect(logs.lines()).toEqual([
      expect.objectContaining({
        level: 'info',
        requestId: result.headers['x-request-id'],
        apiGatewayRequestId: 'request-id',
        lambdaRequestId: 'lambda-invocation-id',
        method: 'GET',
        route: '/health',
        status: 200,
      }),
    ]);
  });

  it('keeps the local logging contract for a client id, a 404 and without a Lambda context', async () => {
    const logs = captureLogs();
    const lambda = createHandler(logs.logger);

    const kept = await lambda(
      httpApiEvent('/health', { 'x-request-id': 'abc-123' }),
      lambdaContext,
    );
    const missing = await lambda(httpApiEvent('/missing?q=SENTINEL_QUERY_VALUE'), {} as Context);

    const [first, second] = logs.lines();
    expect(kept.headers['x-request-id']).toBe('abc-123');
    expect(first).toMatchObject({ requestId: 'abc-123', status: 200 });
    expect(second).toMatchObject({
      level: 'warn',
      requestId: missing.headers['x-request-id'],
      apiGatewayRequestId: 'request-id',
      route: 'unmatched',
      status: 404,
    });
    expect(second).not.toHaveProperty('lambdaRequestId');
    expect(logs.raw()).not.toContain('SENTINEL_QUERY_VALUE');
  });

  it('drops platform ids with unsafe characters', async () => {
    const logs = captureLogs();
    const event = httpApiEvent('/health', {}, 'bad id\n{"forged":true}');

    await createHandler(logs.logger)(event, lambdaContext);

    expect(logs.lines()[0]).not.toHaveProperty('apiGatewayRequestId');
    expect(logs.lines()).toHaveLength(1);
  });

  it('answers 500 sanitized in both languages and logs the error with all ids', async () => {
    const logs = captureLogs();
    const app = createApp({ logger: logs.logger });
    app.get('/boom', () => {
      throw new Error('SENTINEL_INTERNAL_DETAIL');
    });
    const lambda = handle(app);

    const result = await lambda(httpApiEvent('/boom', { 'accept-language': 'pt-BR' }), context);

    expect(result.statusCode).toBe(500);
    expect(result.headers['content-language']).toBe('pt-BR');
    expect(errorEnvelopeSchema.parse(JSON.parse(result.body)).error).toEqual({
      code: 'internal_error',
      message: 'Ocorreu um erro inesperado.',
    });
    expect(logs.lines()[0]).toMatchObject({
      level: 'error',
      requestId: result.headers['x-request-id'],
      status: 500,
    });
    expect(logs.raw()).not.toContain('SENTINEL_INTERNAL_DETAIL');
  });

  it.each([
    ['a string', () => 'SENTINEL_THROWN_STRING'],
    ['an object', () => ({ secret: 'SENTINEL_THROWN_STRING' })],
    ['null', () => null],
  ])('does not reject the invocation when a handler throws %s', async (_name, value) => {
    const logs = captureLogs();
    const app = createApp({ logger: logs.logger });
    app.get('/throws', () => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw value();
    });

    const result = await handle(app)(httpApiEvent('/throws'), context);

    expect(result.statusCode).toBe(500);
    expect(errorEnvelopeSchema.parse(JSON.parse(result.body)).error.code).toBe('internal_error');
    expect(result.body).not.toContain('SENTINEL_THROWN_STRING');
    expect(logs.lines()).toHaveLength(1);
    expect(logs.lines()[0]).toMatchObject({
      level: 'error',
      requestId: result.headers['x-request-id'],
      status: 500,
    });
    expect(logs.raw()).not.toContain('SENTINEL_THROWN_STRING');
  });

  it('works without a Lambda context and logs no lambdaRequestId', async () => {
    const logs = captureLogs();

    const result = await createHandler(logs.logger)(httpApiEvent('/health'), undefined);

    expect(result.statusCode).toBe(200);
    expect(logs.lines()[0]).toMatchObject({ apiGatewayRequestId: 'request-id' });
    expect(logs.lines()[0]).not.toHaveProperty('lambdaRequestId');
  });
});

describe('Lambda client IP', () => {
  it('sets the rate-limit IP header from sourceIp and drops a client value', async () => {
    const seen: (string | null)[] = [];
    const handler = (request: Request) => {
      seen.push(request.headers.get('x-certlab-client-ip'));
      return Promise.resolve(new Response(null, { status: 204 }));
    };
    const lambda = createHandler(captureLogs().logger, {
      trustedOrigins: ['https://web.certlab.test'],
      handler,
      ...stubSession(),
    });

    await lambda(
      httpApiEvent('/auth/get-session', { 'X-Certlab-Client-IP': '203.0.113.9' }),
      context,
    );
    await lambda(httpApiEvent('/auth/get-session'), context);

    expect(seen).toEqual(['192.0.2.1', '192.0.2.1']);
  });
});
