import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const apiRoot = join(import.meta.dirname, '..', '..');

/**
 * Runs the command of the workflow (`src/infrastructure/db/migrate-stage.ts`) with only the migration variables of
 * env: outside GitHub Actions and with no URL or summary file unless env sets them.
 */
export function migrateStage(env: Record<string, string> = {}) {
  const inherited = { ...process.env };
  delete inherited.CERTLAB_MIGRATION_DATABASE_URL;
  return spawnSync(
    join(apiRoot, 'node_modules', '.bin', 'tsx'),
    ['src/infrastructure/db/migrate-stage.ts'],
    {
      cwd: apiRoot,
      encoding: 'utf8',
      env: { ...inherited, GITHUB_ACTIONS: 'false', GITHUB_STEP_SUMMARY: '', ...env },
    },
  );
}

/** Tags of the committed journal, in order, so the tests that use it accept the next migration. */
export async function committedTags(): Promise<string[]> {
  const journal = JSON.parse(
    await readFile(join(apiRoot, 'migrations', 'meta', '_journal.json'), 'utf8'),
  ) as { entries: { tag: string }[] };
  return journal.entries.map((entry) => entry.tag);
}
