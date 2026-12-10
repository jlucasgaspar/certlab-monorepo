import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const run = promisify(execFile);
const probe = fileURLToPath(new URL('./helpers/stdout-probe.ts', import.meta.url));

describe('default logger', () => {
  it('writes the JSON line to the real stdout with the response request id', async () => {
    const { stdout, stderr } = await run(process.execPath, ['--import', 'tsx', probe], {
      env: { ...process.env, LOG_LEVEL: 'info' },
    });

    const lines = stdout.split('\n').filter((line) => line !== '');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      level: 'info',
      requestId: stderr.trim(),
      apiGatewayRequestId: 'request-id',
      lambdaRequestId: 'lambda-invocation-id',
      route: '/health',
      status: 200,
    });
    expect(stdout).not.toContain('SENTINEL');
  });
});
