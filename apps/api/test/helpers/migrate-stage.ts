import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const apiRoot = join(import.meta.dirname, '..', '..');

/**
 * Runs the command of the workflow (`src/db/migrate-stage.ts`) with only the migration variables of
 * env: outside GitHub Actions and with no URL or summary file unless env sets them.
 */
export function migrateStage(env: Record<string, string> = {}) {
  const inherited = { ...process.env };
  delete inherited.CERTLAB_MIGRATION_DATABASE_URL;
  return spawnSync(join(apiRoot, 'node_modules', '.bin', 'tsx'), ['src/db/migrate-stage.ts'], {
    cwd: apiRoot,
    encoding: 'utf8',
    env: { ...inherited, GITHUB_ACTIONS: 'false', GITHUB_STEP_SUMMARY: '', ...env },
  });
}
