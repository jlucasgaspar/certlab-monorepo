import { errorEnvelopeSchema } from '@certlab/contracts/errors';
import { describe, expect, it } from 'vitest';

import { createApp } from '../src/app';
import { captureLogs } from './helpers/log-capture';

function setup() {
  const logs = captureLogs();
  const app = createApp({ logger: logs.logger });
  app.get('/items/:id', (c) => c.json({ ok: true }));
  app.get('/boom', () => {
    throw new Error('SENTINEL_INTERNAL_DETAIL secret-connection-string');
  });
  app.post('/echo', async (c) => c.json({ received: (await c.req.text()).length }));
  return { app, logs };
}

describe('request logging', () => {
  it('logs one JSON line for /health with the same id as the response header', async () => {
    const { app, logs } = setup();

    const response = await app.request('/health');
    const requestId = response.headers.get('X-Request-ID');

    const lines = logs.lines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: 'info',
      msg: 'request completed',
      requestId,
      method: 'GET',
      route: '/health',
      status: 200,
    });
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(lines[0]?.durationMs).toEqual(expect.any(Number));
    expect(lines[0]?.durationMs as number).toBeGreaterThanOrEqual(0);
    expect(lines[0]?.time).toEqual(expect.any(String));
  });

  it('keeps a valid incoming id in the response and the log', async () => {
    const { app, logs } = setup();

    const response = await app.request('/health', { headers: { 'X-Request-ID': 'client-id_1=a' } });

    expect(response.headers.get('X-Request-ID')).toBe('client-id_1=a');
    expect(logs.lines()[0]?.requestId).toBe('client-id_1=a');
  });

  it.each([
    ['invalid charset', 'bad id!\u0000'.replace('\u0000', '') + '<script>'],
    ['too long', 'a'.repeat(256)],
    ['empty', ''],
  ])('replaces an %s incoming id with a generated one', async (_name, incoming) => {
    const { app, logs } = setup();

    const response = await app.request('/health', { headers: { 'X-Request-ID': incoming } });
    const id = response.headers.get('X-Request-ID');

    expect(id).not.toBe(incoming);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(logs.lines()[0]?.requestId).toBe(id);
    expect(logs.raw()).not.toContain('<script>');
  });

  it('generates distinct ids for independent calls', async () => {
    const { app } = setup();

    const first = (await app.request('/health')).headers.get('X-Request-ID');
    const second = (await app.request('/health')).headers.get('X-Request-ID');

    expect(first).not.toBe(second);
  });

  it('logs the route pattern, never the path values or the query', async () => {
    const { app, logs } = setup();

    await app.request('/items/SENTINEL_PATH_VALUE?token=SENTINEL_QUERY_VALUE');

    expect(logs.lines()[0]).toMatchObject({ route: '/items/:id', status: 200 });
    expect(logs.raw()).not.toContain('SENTINEL_PATH_VALUE');
    expect(logs.raw()).not.toContain('SENTINEL_QUERY_VALUE');
  });

  it('exposes a request scoped logger bound to the request id', async () => {
    const { app, logs } = setup();
    app.get('/scoped', (c) => {
      c.get('logger').info('inside handler');
      return c.json({});
    });

    const response = await app.request('/scoped');
    const id = response.headers.get('X-Request-ID');

    const lines = logs.lines();
    expect(lines.map((line) => line.msg)).toEqual(['inside handler', 'request completed']);
    expect(lines.every((line) => line.requestId === id)).toBe(true);
  });
});

describe('404', () => {
  it('keeps the correlation and logs a warn line without the path', async () => {
    const { app, logs } = setup();

    const response = await app.request('/SENTINEL_MISSING_PATH?q=SENTINEL_QUERY_VALUE');
    const id = response.headers.get('X-Request-ID');

    expect(response.status).toBe(404);
    expect(logs.lines()[0]).toMatchObject({
      level: 'warn',
      requestId: id,
      method: 'GET',
      route: 'unmatched',
      status: 404,
    });
    expect(logs.raw()).not.toContain('SENTINEL_MISSING_PATH');
    expect(logs.raw()).not.toContain('SENTINEL_QUERY_VALUE');
  });
});

describe('500', () => {
  it('returns the sanitized envelope with the request id and logs at error level', async () => {
    const { app, logs } = setup();

    const response = await app.request('/boom');
    const id = response.headers.get('X-Request-ID');
    const text = await response.text();

    expect(response.status).toBe(500);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(errorEnvelopeSchema.parse(JSON.parse(text))).toEqual({
      error: { code: 'internal_error', message: 'An unexpected error occurred.' },
    });
    expect(text).not.toContain('SENTINEL_INTERNAL_DETAIL');

    const lines = logs.lines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: 'error',
      requestId: id,
      method: 'GET',
      route: '/boom',
      status: 500,
      errorType: 'Error',
    });
    expect(logs.raw()).not.toContain('SENTINEL_INTERNAL_DETAIL');
    expect(logs.raw()).not.toContain('secret-connection-string');
  });

  it.each([
    [undefined, 'en', 'An unexpected error occurred.'],
    ['en', 'en', 'An unexpected error occurred.'],
    ['pt-BR', 'pt-BR', 'Ocorreu um erro inesperado.'],
    ['fr-FR', 'en', 'An unexpected error occurred.'],
  ])('negotiates Accept-Language %j', async (acceptLanguage, language, message) => {
    const { app } = setup();

    const response = await app.request('/boom', {
      headers: acceptLanguage === undefined ? {} : { 'Accept-Language': acceptLanguage },
    });
    const body = errorEnvelopeSchema.parse(await response.json());

    expect(response.status).toBe(500);
    expect(response.headers.get('Content-Language')).toBe(language);
    expect(response.headers.get('X-Request-ID')).toBeTruthy();
    expect(body.error).toEqual({ code: 'internal_error', message });
  });
});

describe('500 from values that are not errors', () => {
  it.each([
    ['a string', () => 'SENTINEL_THROWN_STRING'],
    ['an object', () => ({ secret: 'SENTINEL_THROWN_STRING' })],
    ['null', () => null],
    ['undefined', () => undefined],
  ])('answers the sanitized 500 and logs once when a handler throws %s', async (_name, value) => {
    const { app, logs } = setup();
    app.get('/throws', () => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw value();
    });

    const response = await app.request('/throws', { headers: { 'Accept-Language': 'pt-BR' } });
    const text = await response.text();

    expect(response.status).toBe(500);
    expect(response.headers.get('Content-Language')).toBe('pt-BR');
    expect(errorEnvelopeSchema.parse(JSON.parse(text)).error.code).toBe('internal_error');
    expect(text).not.toContain('SENTINEL_THROWN_STRING');
    expect(logs.lines()).toHaveLength(1);
    expect(logs.lines()[0]).toMatchObject({
      level: 'error',
      requestId: response.headers.get('X-Request-ID'),
      status: 500,
      errorType: 'Error',
    });
    expect(logs.raw()).not.toContain('SENTINEL_THROWN_STRING');
  });

  it('logs the constructor name, not the caller controllable name property', async () => {
    const { app, logs } = setup();
    class CustomFailure extends Error {}
    app.get('/named', () => {
      const error = new CustomFailure('m');
      error.name = 'SENTINEL_ERROR_NAME';
      throw error;
    });

    await app.request('/named');

    expect(logs.lines()[0]).toMatchObject({ status: 500, errorType: 'CustomFailure' });
    expect(logs.raw()).not.toContain('SENTINEL_ERROR_NAME');
  });
});

describe('404 languages', () => {
  it.each([
    [undefined, 'en', 'The requested resource was not found.'],
    ['pt-BR', 'pt-BR', 'O recurso solicitado não foi encontrado.'],
    ['fr-FR', 'en', 'The requested resource was not found.'],
  ])(
    'negotiates Accept-Language %j and keeps the id',
    async (acceptLanguage, language, message) => {
      const { app, logs } = setup();

      const response = await app.request('/nope', {
        headers: acceptLanguage === undefined ? {} : { 'Accept-Language': acceptLanguage },
      });
      const body = errorEnvelopeSchema.parse(await response.json());

      expect(response.headers.get('Content-Language')).toBe(language);
      expect(body.error).toEqual({ code: 'not_found', message });
      expect(logs.lines()[0]?.requestId).toBe(response.headers.get('X-Request-ID'));
    },
  );
});

describe('sensitive input never reaches the logs', () => {
  const sentinels = {
    authorization: 'Bearer SENTINEL_AUTHORIZATION_TOKEN',
    cookie: 'session=SENTINEL_COOKIE_VALUE',
    query: 'SENTINEL_QUERY_VALUE',
    body: 'SENTINEL_BODY_VALUE',
    custom: 'SENTINEL_CUSTOM_HEADER_VALUE',
  };

  async function exercise(path: string) {
    const { app, logs } = setup();
    const response = await app.request(`${path}?secret=${sentinels.query}`, {
      method: 'POST',
      headers: {
        Authorization: sentinels.authorization,
        Cookie: sentinels.cookie,
        'X-Custom': sentinels.custom,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ password: sentinels.body }),
    });
    return { response, raw: logs.raw() };
  }

  it.each(['/echo', '/boom-post', '/health'])('on %s', async (path) => {
    const { raw } = await exercise(path);

    expect(raw).not.toBe('');
    for (const sentinel of Object.values(sentinels)) {
      expect(raw).not.toContain(sentinel);
    }
    expect(raw.toLowerCase()).not.toContain('authorization');
    expect(raw.toLowerCase()).not.toContain('cookie');
  });

  it('on a thrown error with a sensitive request', async () => {
    const { app, logs } = setup();
    app.post('/boom-sensitive', () => {
      throw new Error(`failed for ${sentinels.body} ${sentinels.authorization}`);
    });

    const response = await app.request(`/boom-sensitive?secret=${sentinels.query}`, {
      method: 'POST',
      headers: { Authorization: sentinels.authorization, Cookie: sentinels.cookie },
      body: sentinels.body,
    });

    expect(response.status).toBe(500);
    expect(response.headers.get('Set-Cookie')).toBeNull();
    for (const sentinel of Object.values(sentinels)) {
      expect(logs.raw()).not.toContain(sentinel);
      expect(await response.clone().text()).not.toContain(sentinel);
    }
  });

  it('when the response sets a cookie', async () => {
    const { app, logs } = setup();
    app.get('/login', (c) => {
      c.header('Set-Cookie', 'sid=SENTINEL_SET_COOKIE_VALUE; HttpOnly');
      return c.json({});
    });

    await app.request('/login');

    expect(logs.raw()).not.toContain('SENTINEL_SET_COOKIE_VALUE');
    expect(logs.raw().toLowerCase()).not.toContain('set-cookie');
  });
});
