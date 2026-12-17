import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const apiRoot = join(import.meta.dirname, '..');

function checkDrift(...args: string[]) {
  return spawnSync(process.execPath, ['scripts/check-migration-drift.mjs', ...args], {
    cwd: apiRoot,
    encoding: 'utf8',
  });
}

describe('migration drift check', () => {
  it('passes when the committed migrations match the auth schema', () => {
    const result = checkDrift();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it('fails when the schema has a change that no migration holds', () => {
    const result = checkDrift('--schema', 'test/fixtures/drifted-auth-schema.ts');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('has changes that no migration holds');
  });

  it('fails when drizzle-kit rejects a rename prompt and still exits with 0', () => {
    const result = checkDrift('--schema', 'test/fixtures/renamed-auth-schema.ts');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('drizzle-kit generate wrote to stderr.');
  });
});
