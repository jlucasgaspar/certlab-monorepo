import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

const apiRoot = join(import.meta.dirname, '..');
const packageDir = join(apiRoot, 'dist', 'lambda-package');
const zipPath = join(packageDir, 'lambda.zip');
const bundlePath = join(packageDir, 'index.mjs');

interface HttpApiResult {
  statusCode: number;
  body: string;
  headers: Record<string, string>;
}

type BundledHandler = (event: unknown, context: unknown) => Promise<HttpApiResult>;

/** An API Gateway HTTP API (payload format 2.0) event. */
function httpApiEvent(path: string): unknown {
  return {
    version: '2.0',
    routeKey: `GET ${path}`,
    rawPath: path,
    rawQueryString: '',
    headers: { host: 'api.example.test' },
    requestContext: {
      accountId: '000000000000',
      apiId: 'api',
      domainName: 'api.example.test',
      domainPrefix: 'api',
      http: {
        method: 'GET',
        path,
        protocol: 'HTTP/1.1',
        sourceIp: '192.0.2.1',
        userAgent: 'vitest',
      },
      requestId: 'request-id',
      routeKey: `GET ${path}`,
      stage: '$default',
      time: '01/Jan/2026:00:00:00 +0000',
      timeEpoch: 0,
    },
    isBase64Encoded: false,
  };
}

function buildAndHash(): string {
  execFileSync(process.execPath, [join(apiRoot, 'scripts', 'package-lambda.mjs')], {
    cwd: apiRoot,
    stdio: 'pipe',
  });
  return createHash('sha256').update(readFileSync(zipPath)).digest('hex');
}

describe('Lambda package', () => {
  it('builds the same zip from the same code', { timeout: 60_000 }, () => {
    const first = buildAndHash();
    const second = buildAndHash();

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(second).toBe(first);
  });

  it('stores one bundle entry with a fixed timestamp', () => {
    buildAndHash();
    const zip = readFileSync(zipPath);

    expect(zip.readUInt32LE(0)).toBe(0x04034b50);
    expect(zip.readUInt16LE(8)).toBe(0); // stored, not compressed
    expect(zip.readUInt16LE(10)).toBe(0); // 00:00:00
    expect(zip.readUInt16LE(12)).toBe((1 << 5) | 1); // 1980-01-01
    expect(zip.subarray(30, 30 + 9).toString()).toBe('index.mjs');
  });

  // Importing the bundle fails with "Dynamic require" when a CommonJS dependency (such as pino) runs
  // inside an ESM bundle without the createRequire banner.
  it('runs the handler from the built ESM bundle', { timeout: 60_000 }, async () => {
    buildAndHash();
    const bundle = (await import(pathToFileURL(bundlePath).href)) as { handler: BundledHandler };

    const health = await bundle.handler(httpApiEvent('/health'), {});
    expect(health.statusCode).toBe(200);
    expect(JSON.parse(health.body)).toEqual({ status: 'ok' });
    expect(health.headers['x-request-id']).toBeTruthy();

    const unknown = await bundle.handler(httpApiEvent('/does-not-exist'), {});
    expect(unknown.statusCode).toBe(404);
  });
});
