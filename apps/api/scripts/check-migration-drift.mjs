// Fails when the Drizzle schema and the committed migrations disagree.
//
//   pnpm --filter @certlab/api db:check
//
// It copies migrations/ to a temporary directory and runs `drizzle-kit generate` against the copy.
// Any new file means the schema has a change that no committed migration holds; the fix is
// `pnpm --filter @certlab/api db:generate` and committing the result. It never connects to a
// database and never writes to migrations/.
//
// Optional arguments, for the drift test: --schema <file> --migrations <dir>, relative to apps/api.

import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const apiRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({
  options: {
    schema: { type: 'string', default: 'src/modules/auth/persistence/schema.ts' },
    migrations: { type: 'string', default: 'migrations' },
  },
});

/** Lists every file under dir, as paths relative to it. */
async function listFiles(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .sort();
}

/** Runs drizzle-kit generate on a copy of the migrations and returns the exit code of the check. */
async function check(workDir) {
  const copy = join(workDir, 'migrations');
  await cp(join(apiRoot, values.migrations), copy, { recursive: true });
  const before = await listFiles(copy);

  // drizzle-kit prefixes --out with "./", so it must be relative to the working directory.
  const result = spawnSync(
    'drizzle-kit',
    [
      'generate',
      '--dialect',
      'postgresql',
      '--schema',
      values.schema,
      '--out',
      relative(apiRoot, copy),
    ],
    // No stdin: a prompt (for example a rename question) fails the check instead of waiting.
    { cwd: apiRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  if (result.error) throw result.error;
  // drizzle-kit 0.31 catches a rejected prompt, writes it to stderr and still exits with 0.
  if (result.status !== 0 || result.stderr.trim() !== '') {
    process.stderr.write(result.stdout + result.stderr);
    console.error(
      result.status !== 0
        ? `drizzle-kit generate exited with status ${result.status}.`
        : 'drizzle-kit generate wrote to stderr.',
    );
    return 1;
  }

  const added = (await listFiles(copy)).filter((file) => !before.includes(file));
  if (added.length > 0) {
    console.error(
      `The schema in ${values.schema} has changes that no migration holds (${added.join(', ')}).`,
    );
    console.error('Run `pnpm --filter @certlab/api db:generate` and commit the new migration.');
    return 1;
  }

  console.log(`Migrations in ${values.migrations} match ${values.schema}.`);
  return 0;
}

const workDir = await mkdtemp(join(tmpdir(), 'certlab-migration-drift-'));
try {
  process.exitCode = await check(workDir);
} finally {
  await rm(workDir, { recursive: true, force: true });
}
