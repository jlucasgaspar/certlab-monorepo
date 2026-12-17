// Migrates the stage database (LAB-53). Only the `Migrate the stage database` step of the
// `Stage Terraform` workflow runs it, with the URL of /certlab/stage/database/migration-url:
//
//   CERTLAB_MIGRATION_DATABASE_URL=... pnpm --filter @certlab/api db:migrate:stage
//
// It prints only tags, counts and check names, and writes the schema revision to the job summary.
// An error prints its SQLSTATE and the server message, or only its code for a client error, whose
// message can name the host. Never the URL. See docs/stage-api-deploy.md#migrations.

import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import pg from 'pg';

import { describeError, MigrationStepError, runStageMigration } from './stage-migration';

const apiRoot = join(import.meta.dirname, '..', '..');
const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

const print = (line: string) => process.stdout.write(`${line}\n`);

/** Checks the URL before any connection: TLS required and the direct endpoint, never the pooler. */
function connectionConfig(value: string | undefined): pg.ClientConfig {
  if (value === undefined || value === '') {
    throw new MigrationStepError('CERTLAB_MIGRATION_DATABASE_URL is not set.');
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new MigrationStepError('CERTLAB_MIGRATION_DATABASE_URL is not a valid URL.');
  }
  if (process.env.GITHUB_ACTIONS === 'true') {
    // Masks the parts that a library or a server message could print, in addition to the whole URL
    // that the step masks: the host, its first label (the endpoint ID on Neon) and the password.
    const endpoint = url.hostname.split('.')[0] ?? '';
    for (const secret of [
      url.hostname,
      endpoint,
      endpoint.replace(/-pooler$/, ''),
      decodeURIComponent(url.password),
    ]) {
      if (secret !== '') print(`::add-mask::${secret}`);
    }
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw new MigrationStepError('The migration URL must be a postgres:// URL.');
  }
  const local = loopbackHosts.has(url.hostname);
  const sslmode = url.searchParams.get('sslmode');
  if (!local && (sslmode === null || !['require', 'verify-full'].includes(sslmode))) {
    throw new MigrationStepError('The migration URL must require TLS (sslmode=require).');
  }
  if (url.hostname.split('.')[0]?.endsWith('-pooler') === true) {
    throw new MigrationStepError(
      'The migration URL must use the direct endpoint: the lock and the transaction need a session.',
    );
  }
  // pg 8 already treats sslmode=require as verify-full, with a deprecation warning. Saying so keeps
  // the certificate check when pg 9 gives require its libpq meaning, and silences the warning.
  if (sslmode === 'require') url.searchParams.set('sslmode', 'verify-full');
  return { connectionString: url.href, application_name: 'certlab-stage-migration' };
}

async function main() {
  const config = connectionConfig(process.env.CERTLAB_MIGRATION_DATABASE_URL);
  const roles = join(apiRoot, 'db', 'roles');
  const client = new pg.Client(config);
  await client.connect();
  try {
    const result = await runStageMigration(client, {
      migrationsFolder: join(apiRoot, 'migrations'),
      grantsSql: await readFile(join(roles, 'grants.sql'), 'utf8'),
      verifySql: await readFile(join(roles, 'verify-grants.sql'), 'utf8'),
    });
    const applied = result.applied.length === 0 ? 'none' : result.applied.join(', ');
    const failed = result.checks.filter((check) => !check.ok);
    print(`Migrations applied by this run: ${applied}`);
    print('grants.sql: applied');
    print(
      `verify-grants.sql: ${String(result.checks.length)} checks, ${String(failed.length)} failed`,
    );
    for (const check of failed) print(`  failed: ${check.check_name}`);
    print(`Schema revision: ${result.schemaRevision}`);

    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (summary !== undefined && summary !== '') {
      await appendFile(
        summary,
        [
          `- Schema revision: \`${result.schemaRevision}\`, applied by this run: ${applied}`,
          `- verify-grants.sql: ${String(result.checks.length)} checks, ${String(failed.length)} failed`,
          '',
        ].join('\n'),
      );
    }
    if (result.checks.length === 0 || failed.length > 0) {
      throw new MigrationStepError('verify-grants.sql did not pass every check.');
    }
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`Migration step failed: ${describeError(error)}\n`);
  process.exitCode = 1;
});
