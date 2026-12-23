import { GetParameterCommand, type SSMClient } from '@aws-sdk/client-ssm';
import { errorEnvelopeSchema } from '@certlab/contracts/errors';
import type { Context } from 'aws-lambda';
import { describe, expect, it, vi } from 'vitest';

import { loadAuth, type SecretReader } from '../src/modules/auth/runtime';
import { readAuthEnabled, readAuthSettings, SettingError } from '../src/modules/auth/settings';
import { ssmSecretReader } from '../src/infrastructure/aws/parameters';
import { databaseConnection } from '../src/infrastructure/db/runtime-database';
import { createMemoryTransport } from '../src/infrastructure/email/transport';
import { startLambda } from '../src/lambda';
import { httpApiEvent } from './fixtures/http-api-v2-event';
import { testSecret, trustedOrigin } from './helpers/auth-harness';
import { captureLogs } from './helpers/log-capture';

// Startup of auth (docs/auth-contract.md, "Configuration per environment" and "Roll back"). Test
// values only; nothing here reaches AWS or a database.

const enabledEnv = {
  AUTH_ENABLED: 'true',
  AUTH_BASE_URL: 'https://api.certlab.test',
  AUTH_TRUSTED_ORIGINS: 'https://web.certlab.test',
  AUTH_COOKIE_PREFIX: 'certlab-test',
  AUTH_SECURE_COOKIES: 'true',
  AUTH_SECRET_PARAMETER: '/test/auth/secret',
  DATABASE_URL_PARAMETER: '/test/database/runtime-url',
  EMAIL_FROM: 'no-reply@certlab.test',
};

const databaseUrl = 'postgres://app:sentinel-db-password@127.0.0.1:5432/certlab';

const secrets: Record<string, string> = {
  AUTH_SECRET: testSecret,
  DATABASE_URL: databaseUrl,
  GOOGLE_CLIENT_ID: 'sentinel-google-client-id',
  GOOGLE_CLIENT_SECRET: 'sentinel-google-client-secret',
  GITHUB_CLIENT_ID: 'sentinel-github-client-id',
  GITHUB_CLIENT_SECRET: 'sentinel-github-client-secret',
  RESEND_API_KEY: 'sentinel-resend-api-key',
};
const reader = (values: Record<string, string | undefined> = secrets): SecretReader =>
  vi.fn((setting: string) => Promise.resolve(values[setting]));

const email = { create: () => createMemoryTransport() };

const lambdaContext = { awsRequestId: 'lambda-invocation-id' } as Context;

describe('AUTH_ENABLED', () => {
  it.each([
    [undefined, false],
    ['', false],
    ['false', false],
    ['true', true],
  ])('reads %j as %s', (value, expected) => {
    expect(readAuthEnabled({ AUTH_ENABLED: value })).toBe(expected);
  });

  it.each(['TRUE', 'yes', '1'])('refuses %j', (value) => {
    expect(() => readAuthEnabled({ AUTH_ENABLED: value })).toThrow(
      new SettingError('AUTH_ENABLED', 'invalid'),
    );
  });
});

describe('auth settings', () => {
  it('reads the non-secret settings', () => {
    expect(readAuthSettings(enabledEnv)).toEqual({
      baseURL: 'https://api.certlab.test',
      trustedOrigins: ['https://web.certlab.test'],
      cookiePrefix: 'certlab-test',
      secureCookies: true,
      requireInvite: true,
    });
  });

  it.each([
    [undefined, true],
    ['true', true],
    ['false', false],
  ])('reads AUTH_REQUIRE_INVITE=%s as %s', (value, expected) => {
    expect(readAuthSettings({ ...enabledEnv, AUTH_REQUIRE_INVITE: value }).requireInvite).toBe(
      expected,
    );
  });

  it.each([
    ['AUTH_BASE_URL', undefined, 'missing'],
    ['AUTH_BASE_URL', 'https://api.certlab.test/auth', 'invalid'],
    ['AUTH_TRUSTED_ORIGINS', '', 'missing'],
    ['AUTH_TRUSTED_ORIGINS', 'https://web.certlab.test/', 'invalid'],
    ['AUTH_TRUSTED_ORIGINS', '*', 'invalid'],
    ['AUTH_COOKIE_PREFIX', 'Certlab Test', 'invalid'],
    ['AUTH_REQUIRE_INVITE', 'no', 'invalid'],
    ['AUTH_SECURE_COOKIES', undefined, 'missing'],
    ['AUTH_SECURE_COOKIES', 'on', 'invalid'],
  ] as const)('refuses %s=%j', (setting, value, reason) => {
    expect(() => readAuthSettings({ ...enabledEnv, [setting]: value })).toThrow(
      new SettingError(setting, reason),
    );
  });
});

describe('the runtime database URL', () => {
  it('accepts a loopback URL without TLS and a remote one with TLS', () => {
    expect(databaseConnection(databaseUrl, 'DATABASE_URL')).toMatchObject({
      host: '127.0.0.1',
      user: 'app',
      database: 'certlab',
      ssl: false,
    });
    expect(
      databaseConnection(
        'postgres://app:pw@db.example.test/certlab?sslmode=require&channel_binding=require',
        'DATABASE_URL',
      ),
    ).toMatchObject({
      host: 'db.example.test',
      ssl: { rejectUnauthorized: true },
      enableChannelBinding: true,
    });
  });

  it('honours sslmode=disable on a loopback host only', () => {
    expect(
      databaseConnection('postgres://app@127.0.0.1:54318/certlab?sslmode=disable', 'DATABASE_URL'),
    ).toMatchObject({ host: '127.0.0.1', ssl: false });
    expect(() =>
      databaseConnection(
        'postgres://app:pw@db.example.test/certlab?sslmode=disable',
        'DATABASE_URL',
      ),
    ).toThrow('DATABASE_URL is invalid.');
  });

  it.each([
    'not a url',
    'mysql://app:pw@127.0.0.1/certlab',
    'postgres://app:pw@db.example.test/certlab',
    'postgres://app:pw@db.example.test/certlab?sslmode=disable',
    'postgres://app:pw@db.example.test/certlab?sslmode=require&host=elsewhere',
    'postgres://127.0.0.1/certlab',
    'postgres://app:sentinel%E0%A4%A@127.0.0.1/certlab',
    'postgres://sentinel%E0%A4%A:pw@127.0.0.1/certlab',
    'postgres://app:pw@127.0.0.1/sentinel%E0%A4%A',
  ])('refuses %s with the setting name only', (value) => {
    expect(() => databaseConnection(value, 'DATABASE_URL')).toThrow(SettingError);
    expect(() => databaseConnection(value, 'DATABASE_URL')).toThrow(/^DATABASE_URL is invalid\.$/);
  });
});

describe('loadAuth', () => {
  it('reads nothing and mounts nothing with AUTH_ENABLED=false', async () => {
    const read = reader();

    const loaded = await loadAuth({
      env: { ...enabledEnv, AUTH_ENABLED: 'false' },
      logger: captureLogs().logger,
      readSecret: read,
      email,
    });

    expect(loaded).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it('builds Better Auth with AUTH_ENABLED=true', async () => {
    const loaded = await loadAuth({
      env: enabledEnv,
      logger: captureLogs().logger,
      readSecret: reader(),
      email,
    });

    expect(loaded?.mount.trustedOrigins).toEqual(['https://web.certlab.test']);
    await loaded?.close();
  });

  it('hands the email transport the values of its secrets, read with the others', async () => {
    const read = reader();
    const create = vi.fn(email.create);

    const loaded = await loadAuth({
      env: enabledEnv,
      logger: captureLogs().logger,
      readSecret: read,
      email: { secrets: ['RESEND_API_KEY'], create },
    });

    expect(create).toHaveBeenCalledWith(enabledEnv, { RESEND_API_KEY: 'sentinel-resend-api-key' });
    expect(read).toHaveBeenCalledWith('RESEND_API_KEY');
    await loaded?.close();
  });

  it.each([
    [
      'a missing setting',
      { ...enabledEnv, AUTH_TRUSTED_ORIGINS: undefined },
      secrets,
      'AUTH_TRUSTED_ORIGINS',
    ],
    ['a missing secret', enabledEnv, { ...secrets, AUTH_SECRET: undefined }, 'AUTH_SECRET'],
    ['an empty secret', enabledEnv, { ...secrets, AUTH_SECRET: '' }, 'AUTH_SECRET'],
    ['a short secret', enabledEnv, { ...secrets, AUTH_SECRET: 'short-sentinel' }, 'AUTH_SECRET'],
    ['a missing database URL', enabledEnv, { ...secrets, DATABASE_URL: undefined }, 'DATABASE_URL'],
    [
      'a missing Google client ID',
      enabledEnv,
      { ...secrets, GOOGLE_CLIENT_ID: undefined },
      'GOOGLE_CLIENT_ID',
    ],
    [
      'an empty Google client secret',
      enabledEnv,
      { ...secrets, GOOGLE_CLIENT_SECRET: '' },
      'GOOGLE_CLIENT_SECRET',
    ],
    [
      'a missing GitHub client ID',
      enabledEnv,
      { ...secrets, GITHUB_CLIENT_ID: undefined },
      'GITHUB_CLIENT_ID',
    ],
    [
      'an empty GitHub client secret',
      enabledEnv,
      { ...secrets, GITHUB_CLIENT_SECRET: '' },
      'GITHUB_CLIENT_SECRET',
    ],
    [
      'an invalid database URL',
      enabledEnv,
      { ...secrets, DATABASE_URL: 'postgres://app:sentinel-db-password@db.example.test/x' },
      'DATABASE_URL',
    ],
    [
      'a database URL with a malformed encoding',
      enabledEnv,
      { ...secrets, DATABASE_URL: 'postgres://app:sentinel-db-password%E0%A4%A@127.0.0.1/x' },
      'DATABASE_URL',
    ],
  ])(
    'fails the startup on %s, logging the setting and no value',
    async (_case, env, values, setting) => {
      const logs = captureLogs();

      await expect(
        loadAuth({ env, logger: logs.logger, readSecret: reader(values), email }),
      ).rejects.toThrow(SettingError);

      expect(logs.lines()).toEqual([
        expect.objectContaining({
          level: 'error',
          setting,
          msg: 'auth startup failed: a required setting is missing or invalid',
        }),
      ]);
      expect(logs.raw()).not.toMatch(/sentinel|test-secret|certlab\.test/);
    },
  );

  it('keeps only the type of a failed secret read', async () => {
    const logs = captureLogs();
    class ParameterNotFound extends Error {}
    const failing: SecretReader = () =>
      Promise.reject(new ParameterNotFound('sentinel /test/auth/secret'));

    await expect(
      loadAuth({ env: enabledEnv, logger: logs.logger, readSecret: failing, email }),
    ).rejects.toThrow('AUTH_SECRET is not set.');

    expect(logs.lines()).toEqual([
      expect.objectContaining({ setting: 'AUTH_SECRET', errorType: 'ParameterNotFound' }),
    ]);
    expect(logs.raw()).not.toContain('sentinel');
  });
});

describe('ssmSecretReader', () => {
  it('reads the parameter named by <SETTING>_PARAMETER, decrypted', async () => {
    const send = vi.fn(() => Promise.resolve({ Parameter: { Value: 'value-from-ssm' } }));
    const read = ssmSecretReader(enabledEnv, { send } as unknown as SSMClient);

    await expect(read('AUTH_SECRET')).resolves.toBe('value-from-ssm');

    const [command] = send.mock.calls[0] as unknown as [GetParameterCommand];
    expect(command).toBeInstanceOf(GetParameterCommand);
    expect(command.input).toEqual({ Name: '/test/auth/secret', WithDecryption: true });
  });

  it('refuses a missing parameter name before any call', async () => {
    const send = vi.fn();
    const read = ssmSecretReader({}, { send } as unknown as SSMClient);

    await expect(read('DATABASE_URL')).rejects.toThrow(
      new SettingError('DATABASE_URL_PARAMETER', 'missing'),
    );
    expect(send).not.toHaveBeenCalled();
  });
});

describe('the Lambda startup', () => {
  it('serves /health and answers 404 on /auth/* with AUTH_ENABLED=false', async () => {
    const read = reader();
    const handler = await startLambda({
      env: { AUTH_ENABLED: 'false' },
      logger: captureLogs().logger,
      readSecret: read,
    });

    expect((await handler(httpApiEvent('/health'), lambdaContext)).statusCode).toBe(200);
    expect((await handler(httpApiEvent('/auth/get-session'), lambdaContext)).statusCode).toBe(404);
    expect(read).not.toHaveBeenCalled();
  });

  it('mounts /auth/* and its CORS with AUTH_ENABLED=true', async () => {
    const handler = await startLambda({
      env: enabledEnv,
      logger: captureLogs().logger,
      readSecret: reader(),
    });
    const event = httpApiEvent(
      '/auth/sign-in/email',
      { origin: 'https://web.certlab.test', 'access-control-request-method': 'POST' },
      'request-id',
      'OPTIONS',
    );

    const result = await handler(event, lambdaContext);

    expect(result.statusCode).toBe(204);
    expect(result.headers['access-control-allow-origin']).toBe('https://web.certlab.test');
  });

  it.each([
    ['a missing', undefined],
    ['an empty', ' '],
    ['an invalid', 'Certlab <sentinel@certlab.test>'],
  ])(
    'fails the cold start on %s EMAIL_FROM, logging the setting and no value',
    async (_c, from) => {
      const logs = captureLogs();

      await expect(
        startLambda({
          env: { ...enabledEnv, EMAIL_FROM: from },
          logger: logs.logger,
          readSecret: reader(),
        }),
      ).rejects.toThrow(SettingError);
      expect(logs.lines()).toEqual([expect.objectContaining({ setting: 'EMAIL_FROM' })]);
      expect(logs.raw()).not.toMatch(/sentinel|certlab\.test/);
    },
  );

  it('fails the cold start without the Resend API key, logging the setting and no value', async () => {
    const logs = captureLogs();

    await expect(
      startLambda({
        env: enabledEnv,
        logger: logs.logger,
        readSecret: reader({ ...secrets, RESEND_API_KEY: undefined }),
      }),
    ).rejects.toThrow('RESEND_API_KEY is not set.');
    expect(logs.lines()).toEqual([expect.objectContaining({ setting: 'RESEND_API_KEY' })]);
    expect(logs.raw()).not.toMatch(/sentinel/);
  });

  it('reads no Resend API key when another transport replaces it', async () => {
    const read = reader({ ...secrets, RESEND_API_KEY: undefined });

    await startLambda({
      env: enabledEnv,
      logger: captureLogs().logger,
      readSecret: read,
      email,
    });

    expect(read).not.toHaveBeenCalledWith('RESEND_API_KEY');
  });

  it('fails the cold start when a secret parameter name is missing', async () => {
    const logs = captureLogs();
    const env = { ...enabledEnv, AUTH_SECRET_PARAMETER: undefined };

    await expect(
      startLambda({
        env,
        logger: logs.logger,
        readSecret: ssmSecretReader(env, { send: vi.fn() } as unknown as SSMClient),
      }),
    ).rejects.toThrow('AUTH_SECRET_PARAMETER is not set.');
    expect(logs.lines()).toEqual([expect.objectContaining({ setting: 'AUTH_SECRET_PARAMETER' })]);
  });
});

// LAB-64. The routes that stage exposes (ANY /auth/{proxy+}, GET and OPTIONS /v1/me), through the
// Lambda entry point with each value of AUTH_ENABLED (commands/stage-auth-rollout.md).
describe('the exposed routes through the Lambda', () => {
  const event = (method: string, path: string) =>
    httpApiEvent(
      path,
      method === 'OPTIONS'
        ? { origin: trustedOrigin, 'access-control-request-method': 'GET' }
        : { origin: trustedOrigin },
      'request-id',
      method,
    );

  describe('with AUTH_ENABLED=false', () => {
    it.each([
      ['OPTIONS', '/auth/get-session'],
      ['POST', '/auth/sign-in/email'],
      ['GET', '/v1/me'],
      ['OPTIONS', '/v1/me'],
    ])('answers %s %s with the application 404 and no CORS', async (method, path) => {
      const read = reader();
      const handler = await startLambda({
        env: { AUTH_ENABLED: 'false' },
        logger: captureLogs().logger,
        readSecret: read,
      });

      const result = await handler(event(method, path), lambdaContext);

      expect(result.statusCode).toBe(404);
      expect(errorEnvelopeSchema.parse(JSON.parse(result.body)).error.code).toBe('not_found');
      expect(result.headers['access-control-allow-origin']).toBeUndefined();
      expect(result.headers['x-request-id']).toBeTruthy();
      expect(read).not.toHaveBeenCalled();
    });
  });

  describe('with AUTH_ENABLED=true', () => {
    const start = () =>
      startLambda({
        env: enabledEnv,
        logger: captureLogs().logger,
        readSecret: reader(),
        email,
      });

    it('answers the preflight of /v1/me for a trusted origin', async () => {
      const result = await (await start())(event('OPTIONS', '/v1/me'), lambdaContext);

      expect(result.statusCode).toBe(204);
      expect(result.headers['access-control-allow-origin']).toBe(trustedOrigin);
    });

    it('refuses GET /v1/me without a session', async () => {
      const result = await (await start())(event('GET', '/v1/me'), lambdaContext);

      expect(result.statusCode).toBe(401);
      expect(result.headers['access-control-allow-origin']).toBe(trustedOrigin);
    });

    it('answers 404 under /auth outside the matrix and keeps GET /health', async () => {
      const handler = await start();

      expect((await handler(event('GET', '/auth/not-a-route'), lambdaContext)).statusCode).toBe(
        404,
      );
      expect((await handler(event('GET', '/health'), lambdaContext)).statusCode).toBe(200);
    });
  });
});
