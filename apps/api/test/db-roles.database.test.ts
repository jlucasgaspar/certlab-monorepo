import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

// The checks of the database roles and grants (apps/api/db/roles) live in a shell script, because
// they run the SQL files with psql as each role, the way the maintainer and the pipeline run them.
// This test runs that script in `pnpm test` when a disposable PostgreSQL is configured.
const script = fileURLToPath(new URL('../../../scripts/test-db-roles.sh', import.meta.url));

describe.skipIf(!process.env.CERTLAB_TEST_DATABASE_URL)('database roles and grants', () => {
  it('pass scripts/test-db-roles.sh against the migrations', async () => {
    const { stdout } = await promisify(execFile)('bash', [script], { env: process.env });

    expect(stdout).toContain('Database role checks passed');
  }, 120_000);
});
