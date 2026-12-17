import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  checkJournalOrder,
  MigrationStepError,
  pendingMigrations,
  readRepositoryMigrations,
} from '../src/db/stage-migration';

// The journal guard and the checks that the command of the workflow runs before it connects, with no
// database. test/stage-migration.database.test.ts runs the step on PostgreSQL.

const apiRoot = join(import.meta.dirname, '..');

/** Runs the command of the workflow with this URL, outside GitHub Actions unless asked. */
function migrateStage(url: string | undefined, env: Record<string, string> = {}) {
  const rest = { ...process.env };
  delete rest.CERTLAB_MIGRATION_DATABASE_URL;
  return spawnSync(join(apiRoot, 'node_modules', '.bin', 'tsx'), ['src/db/migrate-stage.ts'], {
    cwd: apiRoot,
    encoding: 'utf8',
    env: {
      ...rest,
      GITHUB_ACTIONS: 'false',
      GITHUB_STEP_SUMMARY: '',
      ...(url === undefined ? {} : { CERTLAB_MIGRATION_DATABASE_URL: url }),
      ...env,
    },
  });
}

const migration = (tag: string, when: number, hash = tag) => ({ tag, when, hash });

describe('journal guard', () => {
  it('reads the committed journal with the hash of the migrator', async () => {
    const migrations = await readRepositoryMigrations(join(apiRoot, 'migrations'));
    expect(migrations.map((entry) => entry.tag)).toEqual(['0000_auth_schema']);
    expect(migrations[0]?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(() => {
      checkJournalOrder(migrations);
    }).not.toThrow();
  });

  it('rejects a repeated or decreasing timestamp in the repository journal', () => {
    expect(() => {
      checkJournalOrder([migration('a', 1), migration('b', 1)]);
    }).toThrow(/two migrations with the timestamp 1: a and b/);
    expect(() => {
      checkJournalOrder([migration('a', 2), migration('b', 1)]);
    }).toThrow(/out of order: b \(1\) is older than a \(2\)/);
  });

  it('returns the pending migrations that are newer than every applied one', () => {
    const repository = [migration('a', 1), migration('b', 2), migration('c', 3)];
    expect(pendingMigrations(repository, [])).toEqual(repository);
    expect(pendingMigrations(repository, [{ when: 1, hash: 'a' }])).toEqual(repository.slice(1));
    expect(pendingMigrations(repository, repository)).toEqual([]);
  });

  it.each([
    ['older', [migration('a', 1), migration('b', 2)], [{ when: 3, hash: 'c' }]],
    ['equal', [migration('a', 1), migration('b', 2)], [{ when: 2, hash: 'other' }]],
  ])('rejects a pending migration %s than the newest applied one', (_, repository, applied) => {
    expect(() => pendingMigrations(repository, applied)).toThrow(MigrationStepError);
  });
});

describe('command of the workflow, before it connects', () => {
  const host = 'ep-example-123456.us-east-1.aws.neon.tech';

  it.each([
    ['no URL', undefined, 'CERTLAB_MIGRATION_DATABASE_URL is not set.'],
    ['an invalid URL', 'not a url', 'is not a valid URL'],
    ['another protocol', `mysql://user:secret@${host}/db?sslmode=require`, 'postgres:// URL'],
    ['no TLS', `postgres://user:secret@${host}/db`, 'must require TLS'],
    ['a weak TLS mode', `postgres://user:secret@${host}/db?sslmode=prefer`, 'must require TLS'],
    [
      'the pooled endpoint',
      `postgres://user:secret@ep-example-123456-pooler.us-east-1.aws.neon.tech/db?sslmode=require`,
      'must use the direct endpoint',
    ],
  ])('refuses %s and prints neither host nor password', (_, url, message) => {
    const result = migrateStage(url);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(result.stdout + result.stderr).not.toMatch(/ep-example|secret/);
  });

  it('masks the host, the endpoint ID and the password in GitHub Actions', () => {
    const result = migrateStage(
      `postgres://user:s%40cret@ep-example-123456-pooler.us-east-1.aws.neon.tech/db?sslmode=require`,
      { GITHUB_ACTIONS: 'true' },
    );
    expect(result.status).toBe(1);
    expect(result.stdout.split('\n').filter((line) => line.startsWith('::add-mask::'))).toEqual([
      '::add-mask::ep-example-123456-pooler.us-east-1.aws.neon.tech',
      '::add-mask::ep-example-123456-pooler',
      '::add-mask::ep-example-123456',
      '::add-mask::s@cret',
    ]);
  });

  it('reports a client error by its code only', () => {
    const result = migrateStage('postgres://user:secret@db.invalid/db?sslmode=require');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/^Migration step failed: Client error \S+ \(details withheld/);
    expect(result.stderr).not.toMatch(/db\.invalid|secret/);
  });
});
