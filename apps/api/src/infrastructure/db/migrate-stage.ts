// Migrates the stage database (LAB-53). Only the `Migrate the stage database` step of the
// `Stage Terraform` workflow runs it, with the URL of /certlab/stage/database/migration-url:
//
//   CERTLAB_MIGRATION_DATABASE_URL=... pnpm --filter @certlab/api db:migrate:stage
//
// It prints only tags, counts, check names, phases and codes, never a text of the server or of the
// driver, and writes the schema revision to the job summary as soon as the migrations commit.
// See docs/stage-api-deploy.md#migrations.

import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import pg from 'pg';

import { connectMigrationClient, escapeCommandData, migrationConnection } from './migration-url';
import {
  describeError,
  inPhase,
  MigrationPhaseError,
  MigrationStepError,
  runStageMigration,
} from './stage-migration';

const apiRoot = join(import.meta.dirname, '..', '..', '..');

const print = (line: string) => process.stdout.write(`${line}\n`);

let summaryFailed = false;

/**
 * Appends lines to the job summary, when the step has one. A failed write never stops the database
 * checks: the log already has the same lines, and the failure is reported after the checks.
 */
async function summarize(...lines: string[]) {
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary === undefined || summary === '') return;
  await appendFile(summary, `${lines.join('\n')}\n`).catch(() => {
    summaryFailed = true;
  });
}

async function main() {
  const { config, secrets } = migrationConnection(process.env.CERTLAB_MIGRATION_DATABASE_URL);
  if (process.env.GITHUB_ACTIONS === 'true') {
    // In addition to the whole URL, which the step masks: the parts that a log could hold.
    for (const secret of secrets) print(`::add-mask::${escapeCommandData(secret)}`);
  }
  const roles = join(apiRoot, 'db', 'roles');
  const client = new pg.Client(config);
  // A connection lost between two queries is emitted here, not by the query in progress. Print it
  // with a controlled message instead of letting the process crash with the text of the driver.
  client.on('error', (error) => {
    process.stderr.write(
      `Migration step: ${describeError(new MigrationPhaseError('connection', error))}\n`,
    );
  });
  await inPhase('connection', () =>
    connectMigrationClient(client, config.enableChannelBinding === true),
  );
  try {
    const result = await runStageMigration(client, {
      migrationsFolder: join(apiRoot, 'migrations'),
      role: 'certlab_migrator',
      grantsSql: await readFile(join(roles, 'grants.sql'), 'utf8'),
      verifySql: await readFile(join(roles, 'verify-grants.sql'), 'utf8'),
      onMigrated: async ({ applied, schemaRevision }) => {
        const tags = applied.length === 0 ? 'none' : applied.join(', ');
        print(`Migrations applied by this run: ${tags}`);
        print(`Schema revision: ${schemaRevision}`);
        await summarize(`- Schema revision: \`${schemaRevision}\`, applied by this run: ${tags}`);
      },
    });
    const failed = result.checks.filter((check) => !check.ok);
    const verified = `verify-grants.sql: ${String(result.checks.length)} checks, ${String(failed.length)} failed`;
    print('grants.sql: applied');
    print(verified);
    for (const check of failed) print(`  failed: ${check.check_name}`);
    await summarize(`- ${verified}`);
    if (result.checks.length === 0 || failed.length > 0) {
      throw new MigrationStepError('verify-grants.sql did not pass every check.');
    }
  } finally {
    await client.end().catch(() => undefined);
  }
}

main()
  .catch((error: unknown) => {
    process.stderr.write(`Migration step failed: ${describeError(error)}\n`);
    process.exitCode = 1;
  })
  .finally(() => {
    // After the result of the database checks, which stays the result of the step.
    if (summaryFailed) {
      process.stderr.write(
        'Migration step: the job summary could not be written; the log of this step has its lines.\n',
      );
    }
  });
