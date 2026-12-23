import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { runStageMigration } from '../src/infrastructure/db/stage-migration';
import { committedTags, migrateStage } from './helpers/migrate-stage';
import { parseTestDatabaseUrl, runDatabaseTests } from './helpers/test-database';

// The database roles and grants of apps/api/db/roles (LAB-52), on a disposable PostgreSQL 18, run the
// way stage runs them: a database owner without superuser (like the Neon owner) runs bootstrap.sql,
// the password reset of the console and enable-login.sql follow, certlab_migrator runs the migration
// step of the pipeline (the real migrations with the Drizzle migrator, then grants.sql and
// verify-grants.sql), and each role tries what it may and may not do. The owner then runs readonly.sql
// for certlab_readonly (LAB-62), which reads the catalog and no row. Roles belong to the whole server, so CERTLAB_TEST_DATABASE_URL must name a superuser of a
// throwaway server where certlab_app, certlab_migrator and certlab_readonly do not exist yet. The test creates them,
// with its own owner and database, and drops them at the end. See "Database" in docs/api.md.

const apiRoot = join(import.meta.dirname, '..');
const migrationsFolder = join(apiRoot, 'migrations');
const roleSql = (file: string) => readFile(join(apiRoot, 'db', 'roles', file), 'utf8');

const runtimeTables = ['account', 'rate_limit', 'session', 'user', 'verification'];
const suffix = randomBytes(4).toString('hex');
const database = `certlab_roles_${suffix}`;
const owner = `certlab_test_owner_${suffix}`;
const other = `certlab_test_other_${suffix}`;
const password = () => randomBytes(24).toString('hex');
const passwords = {
  owner: password(),
  certlab_migrator: password(),
  certlab_app: password(),
  certlab_readonly: password(),
};

interface TableRow {
  table: string;
  owner: string;
  privileges: string[];
  insert_columns: string[];
  update_columns: string[];
}

// Privileges of certlab_app on every relation of the schema public.
const matrixSql = `
  SELECT c.relname::text AS table, pg_get_userbyid(c.relowner)::text AS owner,
    ARRAY(SELECT p FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES',
        'TRIGGER', 'MAINTAIN']) WITH ORDINALITY AS u (p, o)
      WHERE has_table_privilege('certlab_app', c.oid, p) ORDER BY o) AS privileges,
    ARRAY(SELECT a.attname::text FROM pg_attribute AS a
      WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        AND has_column_privilege('certlab_app', c.oid, a.attnum, 'INSERT') ORDER BY a.attnum)
      AS insert_columns,
    ARRAY(SELECT a.attname::text FROM pg_attribute AS a
      WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        AND has_column_privilege('certlab_app', c.oid, a.attnum, 'UPDATE') ORDER BY a.attnum)
      AS update_columns
  FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
  ORDER BY 1`;

describe.skipIf(!runDatabaseTests)('database roles and grants', { timeout: 30_000 }, () => {
  let server: pg.ClientConfig;
  let admin: pg.Client; // superuser, on the database of the URL
  let adminDb: pg.Client; // superuser, on the test database
  let asOwner: pg.Client;
  let asMigrator: pg.Client;
  let asApp: pg.Client;
  let asReadonly: pg.Client;
  let createdRoles = false;
  const clients: pg.Client[] = [];

  const connect = async (user: string, userPassword: string | undefined, db = database) => {
    const client = new pg.Client({ ...server, user, password: userPassword, database: db });
    await client.connect();
    clients.push(client);
    return client;
  };
  const rows = async <Row extends object>(client: pg.Client, text: string) =>
    (await client.query<Row>(text)).rows;
  const columnsOf = async (table: string) =>
    (
      await rows<{ name: string }>(
        adminDb,
        `SELECT attname::text AS name FROM pg_attribute
          WHERE attrelid = 'public.${table}'::regclass AND attnum > 0 AND NOT attisdropped
          ORDER BY attnum`,
      )
    ).map((row) => row.name);

  /** Runs the statement in a transaction that is rolled back. */
  const attempt = async (client: pg.Client, text: string) => {
    await client.query('BEGIN');
    try {
      await client.query(text);
    } finally {
      await client.query('ROLLBACK');
    }
  };
  const expectAllowed = (client: pg.Client, text: string) =>
    expect(attempt(client, text), text).resolves.toBeUndefined();
  const expectDenied = (client: pg.Client, text: string) =>
    expect(attempt(client, text), text).rejects.toMatchObject({ code: '42501' });

  const bootstrap = async () => asOwner.query(await roleSql('bootstrap.sql'));
  const grants = async () => asMigrator.query(await roleSql('grants.sql'));
  const readonly = async () => asOwner.query(await roleSql('readonly.sql'));

  // Each step of a fail-closed case runs as the owner, as certlab_migrator, as the superuser acting
  // as the other role, or as the superuser.
  type Step = ['owner' | 'migrator' | 'other' | 'superuser', string];
  interface FailClosedCase {
    name: string;
    setup: Step[];
    undo: Step[];
    error: RegExp;
  }
  const runStep = async ([who, text]: Step) => {
    if (who === 'owner') await asOwner.query(text);
    else if (who === 'migrator') await asMigrator.query(text);
    else if (who === 'other') await adminDb.query(`SET ROLE ${other}; ${text}; RESET ROLE`);
    else await adminDb.query(text);
  };
  /** Sets the case up, expects the file to fail with its error, undoes it, and runs the file again. */
  const expectFailsClosed = async (
    file: () => Promise<unknown>,
    { setup, undo, error }: FailClosedCase,
  ) => {
    for (const step of setup) await runStep(step);
    try {
      await expect(file()).rejects.toThrow(error);
    } finally {
      for (const step of undo) await runStep(step);
    }
    await file();
  };

  beforeAll(async () => {
    const url = process.env.CERTLAB_TEST_DATABASE_URL;
    if (url === undefined) throw new Error('CERTLAB_TEST_DATABASE_URL is not set.');
    server = parseTestDatabaseUrl(url);
    admin = new pg.Client(server);
    await admin.connect();

    const existing = await rows(
      admin,
      `SELECT rolname FROM pg_roles
        WHERE rolname IN ('certlab_app', 'certlab_migrator', 'certlab_readonly')`,
    );
    if (existing.length > 0) {
      throw new Error(
        'certlab_app, certlab_migrator or certlab_readonly already exists on this server. Use a fresh server.',
      );
    }
    createdRoles = true;

    await admin.query(
      `CREATE ROLE ${owner} LOGIN CREATEROLE CREATEDB PASSWORD '${passwords.owner}'`,
    );
    await admin.query(`CREATE ROLE ${other} NOLOGIN`);
    await admin.query(`CREATE DATABASE ${database} OWNER ${owner}`);
    adminDb = await connect(String(server.user), server.password as string | undefined);
    asOwner = await connect(owner, passwords.owner);
    // An object of the owner, which neither role may reach.
    await asOwner.query('CREATE TABLE public.owner_fixture (id int)');
  });

  afterAll(async () => {
    await Promise.all(clients.map((client) => client.end()));
    if (createdRoles) {
      await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
      await admin.query(`DROP DATABASE IF EXISTS ${database}_probe`);
      await admin.query(
        `DROP ROLE IF EXISTS certlab_app, certlab_migrator, certlab_readonly, ${other}, ${owner}`,
      );
    }
    await admin.end();
  });

  it('bootstrap.sql creates NOLOGIN roles whose password the console can reset', async () => {
    await bootstrap();
    await bootstrap();

    expect(
      await rows(
        admin,
        `SELECT rolname::text, rolcanlogin, rolinherit, rolsuper, rolcreaterole, rolcreatedb,
            rolreplication, rolbypassrls, rolpassword IS NOT NULL AS has_password
          FROM pg_authid WHERE rolname IN ('certlab_app', 'certlab_migrator') ORDER BY 1`,
      ),
    ).toEqual(
      ['certlab_app', 'certlab_migrator'].map((rolname) => ({
        rolname,
        rolcanlogin: false,
        rolinherit: false,
        rolsuper: false,
        rolcreaterole: false,
        rolcreatedb: false,
        rolreplication: false,
        rolbypassrls: false,
        has_password: true,
      })),
    );
    expect(
      await rows(
        admin,
        `SELECT 1 FROM pg_auth_members AS m JOIN pg_roles AS r ON r.oid = m.member
          WHERE r.rolname IN ('certlab_app', 'certlab_migrator')`,
      ),
    ).toEqual([]);
  });

  it('the password reset and enable-login.sql let both roles log in', async () => {
    // Stands in for the password reset in the Neon console, which keeps NOLOGIN.
    for (const role of ['certlab_migrator', 'certlab_app'] as const) {
      await admin.query(`ALTER ROLE ${role} PASSWORD '${passwords[role]}'`);
    }
    await expect(connect('certlab_app', passwords.certlab_app)).rejects.toMatchObject({
      code: '28000',
    });

    await asOwner.query(await roleSql('enable-login.sql'));
    // A second bootstrap after the login keeps LOGIN.
    await bootstrap();
    asMigrator = await connect('certlab_migrator', passwords.certlab_migrator);
    asApp = await connect('certlab_app', passwords.certlab_app);

    expect(
      await rows(
        adminDb,
        `SELECT r.rolname::text AS role,
            has_database_privilege(r.oid, current_database(), 'CONNECT') AS connect,
            has_database_privilege(r.oid, current_database(), 'CREATE') AS create,
            has_database_privilege(r.oid, current_database(), 'TEMPORARY') AS temporary,
            has_schema_privilege(r.oid, 'public', 'USAGE') AS schema_usage,
            has_schema_privilege(r.oid, 'public', 'CREATE') AS schema_create
          FROM pg_roles AS r WHERE r.rolname IN ('certlab_app', 'certlab_migrator') ORDER BY 1`,
      ),
    ).toEqual([
      {
        role: 'certlab_app',
        connect: true,
        create: false,
        temporary: false,
        schema_usage: true,
        schema_create: false,
      },
      {
        role: 'certlab_migrator',
        connect: true,
        create: true,
        temporary: false,
        schema_usage: true,
        schema_create: true,
      },
    ]);
  });

  it('certlab_migrator runs the migration step of the pipeline: migrations, grants.sql, verify', async () => {
    await expect(asOwner.query(await roleSql('grants.sql'))).rejects.toThrow(
      /run grants.sql as certlab_migrator/,
    );

    const step = async () =>
      runStageMigration(asMigrator, {
        migrationsFolder,
        role: 'certlab_migrator',
        grantsSql: await roleSql('grants.sql'),
        verifySql: await roleSql('verify-grants.sql'),
      });
    const tags = await committedTags();
    const result = await step();
    expect(result.applied).toEqual(tags);
    expect(result.schemaRevision).toBe(tags.at(-1));
    // The only failing check is the table of the owner in this test (see the verify-grants test).
    expect(result.checks).toHaveLength(54);
    expect(result.checks.filter((check) => !check.ok)).toEqual([
      { check_name: 'certlab_migrator owns every table of public', ok: false },
    ]);
    expect(await step()).toEqual({ ...result, applied: [] });
    expect(await rows(adminDb, 'SELECT id FROM drizzle.__drizzle_migrations')).toHaveLength(
      tags.length,
    );

    await grants();
    const first = await rows<TableRow>(adminDb, matrixSql);
    await grants();
    expect(await rows<TableRow>(adminDb, matrixSql)).toEqual(first);
  });

  it('the command of the workflow runs both database checks when the job summary cannot be written', async () => {
    const url = new URL(process.env.CERTLAB_TEST_DATABASE_URL ?? '');
    url.username = 'certlab_migrator';
    url.password = passwords.certlab_migrator;
    url.pathname = `/${database}`;
    // A directory as the summary file: every append to it fails.
    const result = migrateStage({
      CERTLAB_MIGRATION_DATABASE_URL: url.href,
      GITHUB_STEP_SUMMARY: tmpdir(),
    });
    expect(result.stdout).toContain(`Schema revision: ${String((await committedTags()).at(-1))}\n`);
    expect(result.stdout).toContain('grants.sql: applied\n');
    // The table of the owner in this test fails one check, as in the step above.
    expect(result.stdout).toContain('verify-grants.sql: 54 checks, 1 failed\n');
    // The database result stays the result of the step; the summary failure follows it.
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(
      'Migration step failed: verify-grants.sql did not pass every check.\n' +
        'Migration step: the job summary could not be written; the log of this step has its lines.\n',
    );
  });

  it('gives certlab_app exactly the runtime privileges, on tables of certlab_migrator', async () => {
    const matrix = await rows<TableRow>(adminDb, matrixSql);
    const dml = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];

    // A table of the migrations that grants.sql does not list shows up here with no privilege.
    expect(
      matrix.map((row) => ({ table: row.table, owner: row.owner, privileges: row.privileges })),
    ).toEqual(
      [
        ...runtimeTables.map((table) => ({ table, owner: 'certlab_migrator', privileges: dml })),
        { table: 'stage_invite', owner: 'certlab_migrator', privileges: ['SELECT'] },
        { table: 'owner_fixture', owner, privileges: [] },
      ].sort((a, b) => a.table.localeCompare(b.table)),
    );
    expect(matrix.find((row) => row.table === 'stage_invite')).toMatchObject({
      insert_columns: [],
      update_columns: ['consumed_at'],
    });
    expect(
      await rows(
        adminDb,
        `SELECT c.relname FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND CASE WHEN c.relkind = 'S'
              THEN has_sequence_privilege('certlab_app', c.oid, 'USAGE, SELECT, UPDATE') END`,
      ),
    ).toEqual([]);
  });

  it('verify-grants.sql, the evidence query of the runbook, passes every check', async () => {
    const checks = await rows<{ check_name: string; ok: boolean }>(
      asApp,
      await roleSql('verify-grants.sql'),
    );
    // The only table that certlab_migrator does not own is the fixture of the owner in this test.
    expect(checks.filter((check) => !check.ok)).toEqual([
      { check_name: 'certlab_migrator owns every table of public', ok: false },
    ]);
    // 5 tables x 4 DML, 6 tables x 4 denied privileges, SELECT, INSERT and DELETE on the invites,
    // one UPDATE check per invite column (6) and the ownership check.
    expect(checks).toHaveLength(20 + 24 + 3 + 6 + 1);

    // A privilege on one column fails the evidence too.
    await asMigrator.query(
      'GRANT INSERT ("email"), REFERENCES ("id") ON "stage_invite" TO certlab_app',
    );
    try {
      const failing = (
        await rows<{ check_name: string; ok: boolean }>(asApp, await roleSql('verify-grants.sql'))
      )
        .filter((check) => !check.ok)
        .map((check) => check.check_name);
      expect(failing).toEqual(
        expect.arrayContaining([
          'certlab_app no INSERT on any column of stage_invite',
          'certlab_app no REFERENCES on any column of stage_invite',
        ]),
      );
    } finally {
      await grants();
    }
  });

  it('certlab_app runs the runtime DML and deletes a user with its session', async () => {
    for (const table of runtimeTables) {
      const [column = 'id'] = await columnsOf(table);
      await expectAllowed(asApp, `SELECT count(*) FROM "${table}"`);
      await expectAllowed(asApp, `INSERT INTO "${table}" SELECT * FROM "${table}" WHERE false`);
      await expectAllowed(asApp, `UPDATE "${table}" SET "${column}" = "${column}" WHERE false`);
      await expectAllowed(asApp, `DELETE FROM "${table}" WHERE false`);
      await expectDenied(asApp, `TRUNCATE "${table}"`);
    }

    // The foreign keys delete the session; referential actions run with the privileges of the owner.
    await asApp.query(
      `INSERT INTO "user" (id, name, email, updated_at)
        VALUES ('lab52-user', 'Probe', 'probe@example.test', now())`,
    );
    await asApp.query(
      `INSERT INTO "session" (id, expires_at, token, updated_at, user_id)
        VALUES ('lab52-session', now() + interval '1 day', 'lab52-token', now(), 'lab52-user')`,
    );
    await asApp.query(`DELETE FROM "user" WHERE id = 'lab52-user'`);
    expect(await rows(asApp, `SELECT id FROM "session" WHERE id = 'lab52-session'`)).toEqual([]);
  });

  it('certlab_app reads and consumes invites but cannot create, delete or change them', async () => {
    // certlab_migrator stands in for the maintainer command, which issues invites.
    await asMigrator.query(
      `INSERT INTO "stage_invite" (email, token_hash, expires_at)
        VALUES ('invitee@example.test', repeat('a', 64), now() + interval '7 days')`,
    );
    const consume = `UPDATE "stage_invite" SET "consumed_at" = now()
      WHERE "token_hash" = repeat('a', 64) AND "consumed_at" IS NULL AND "expires_at" > now()`;
    expect((await asApp.query(consume)).rowCount).toBe(1);
    expect((await asApp.query(consume)).rowCount).toBe(0);
    await asMigrator.query('DELETE FROM "stage_invite"');

    await expectAllowed(asApp, 'SELECT * FROM "stage_invite"');
    await expectDenied(
      asApp,
      'INSERT INTO "stage_invite" SELECT * FROM "stage_invite" WHERE false',
    );
    await expectDenied(asApp, 'DELETE FROM "stage_invite" WHERE false');
    await expectDenied(asApp, 'TRUNCATE "stage_invite"');
    for (const column of await columnsOf('stage_invite')) {
      const update = `UPDATE "stage_invite" SET "${column}" = "${column}" WHERE false`;
      if (column === 'consumed_at') await expectAllowed(asApp, update);
      else await expectDenied(asApp, update);
    }
  });

  it('certlab_app has no DDL and reaches nothing outside its tables', async () => {
    for (const statement of [
      'CREATE TABLE public.lab52_probe (id int)',
      'CREATE TEMP TABLE lab52_probe (id int)',
      'CREATE SCHEMA lab52_probe',
      'CREATE FUNCTION public.lab52_probe() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$',
      'CREATE INDEX lab52_probe ON "user" ("id")',
      'ALTER TABLE "user" ADD COLUMN lab52_probe int',
      'ALTER TABLE "stage_invite" DISABLE TRIGGER ALL',
      'DROP TABLE "stage_invite"',
      'DROP TABLE "user"',
      'SELECT * FROM "drizzle"."__drizzle_migrations"',
      'SELECT * FROM public.owner_fixture',
      'SET ROLE certlab_migrator',
    ]) {
      await expectDenied(asApp, statement);
    }
  });

  it('certlab_migrator stays inside the migration scope', async () => {
    await expectAllowed(
      asMigrator,
      'CREATE TABLE public.lab52_probe (id int); ALTER TABLE public.lab52_probe ADD COLUMN note text; DROP TABLE public.lab52_probe',
    );
    await expectAllowed(asMigrator, 'ALTER TABLE "stage_invite" ADD COLUMN lab52_probe int');
    await expectAllowed(asMigrator, 'CREATE SCHEMA IF NOT EXISTS "drizzle"');
    for (const statement of [
      'CREATE ROLE lab52_probe',
      'ALTER ROLE certlab_app CREATEDB',
      'GRANT certlab_app TO certlab_migrator',
      'SET ROLE certlab_app',
      'SELECT * FROM public.owner_fixture',
      'DROP TABLE public.owner_fixture',
      'ALTER SCHEMA public OWNER TO certlab_migrator',
      `ALTER DATABASE ${database} SET statement_timeout = 0`,
      'CREATE EXTENSION file_fdw',
      'SELECT rolpassword FROM pg_authid',
    ]) {
      await expectDenied(asMigrator, statement);
    }
    // CREATE DATABASE cannot run in a transaction block, so it runs on its own.
    await expect(asMigrator.query(`CREATE DATABASE ${database}_probe`)).rejects.toMatchObject({
      code: '42501',
    });
  });

  it('keeps a table or a function that a migration adds closed to the runtime', async () => {
    await asMigrator.query('CREATE TABLE public.lab52_future (id int)');
    await grants();
    await expectDenied(asApp, 'SELECT * FROM public.lab52_future');
    await expectDenied(asApp, 'INSERT INTO public.lab52_future VALUES (1)');
    await asMigrator.query('DROP TABLE public.lab52_future');

    await asMigrator.query(
      'CREATE FUNCTION public.lab52_future() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$',
    );
    await expectDenied(asApp, 'SELECT public.lab52_future()');
    await asMigrator.query('DROP FUNCTION public.lab52_future()');
  });

  it('grants.sql takes away a table or sequence privilege that PUBLIC holds', async () => {
    await asMigrator.query('CREATE SEQUENCE public.lab52_public_seq');
    await asMigrator.query('GRANT INSERT ON TABLE "stage_invite" TO PUBLIC');
    await asMigrator.query('GRANT USAGE ON SEQUENCE public.lab52_public_seq TO PUBLIC');
    await grants();
    expect(
      await rows(
        adminDb,
        `SELECT has_table_privilege('certlab_app', 'public.stage_invite', 'INSERT') AS invite_insert,
            has_sequence_privilege('certlab_app', 'public.lab52_public_seq', 'USAGE') AS sequence_usage`,
      ),
    ).toEqual([{ invite_insert: false, sequence_usage: false }]);
    await asMigrator.query('DROP SEQUENCE public.lab52_public_seq');
  });

  it('bootstrap.sql removes the extra privileges that the owner granted', async () => {
    await asOwner.query(`GRANT TEMPORARY, CREATE ON DATABASE ${database} TO certlab_app`);
    await asOwner.query('GRANT CREATE ON SCHEMA public TO certlab_app');
    await bootstrap();

    expect(
      await rows(
        adminDb,
        `SELECT has_database_privilege('certlab_app', current_database(), 'TEMPORARY') AS temporary,
            has_database_privilege('certlab_app', current_database(), 'CREATE') AS create,
            has_schema_privilege('certlab_app', 'public', 'CREATE') AS schema_create`,
      ),
    ).toEqual([{ temporary: false, create: false, schema_create: false }]);
  });

  it.each<FailClosedCase>([
    {
      name: 'a database privilege that another role granted',
      setup: [
        ['owner', `GRANT TEMPORARY ON DATABASE ${database} TO ${other} WITH GRANT OPTION`],
        ['other', `GRANT TEMPORARY ON DATABASE ${database} TO certlab_app`],
      ],
      undo: [['owner', `REVOKE TEMPORARY ON DATABASE ${database} FROM ${other} CASCADE`]],
      error: /unexpected privileges: certlab_app: TEMPORARY on database/,
    },
    {
      name: 'a grant on a table that certlab_migrator does not own',
      setup: [['owner', 'GRANT SELECT ON public.owner_fixture TO certlab_app']],
      undo: [['owner', 'REVOKE SELECT ON public.owner_fixture FROM certlab_app']],
      error: /unexpected privileges: certlab_app: grant on relation owner_fixture/,
    },
    {
      name: 'a grant on a column of a table that certlab_migrator does not own',
      setup: [['owner', 'GRANT UPDATE (id) ON public.owner_fixture TO certlab_app']],
      undo: [['owner', 'REVOKE UPDATE (id) ON public.owner_fixture FROM certlab_app']],
      error: /unexpected privileges: certlab_app: grant on column owner_fixture\.id/,
    },
    {
      name: 'an object that certlab_app owns',
      setup: [['superuser', 'ALTER TABLE public.owner_fixture OWNER TO certlab_app']],
      undo: [['superuser', `ALTER TABLE public.owner_fixture OWNER TO ${owner}`]],
      error: /unexpected privileges: .*certlab_app: owns relation owner_fixture/,
    },
    {
      name: 'a membership in another role',
      setup: [['superuser', `GRANT ${other} TO certlab_app`]],
      undo: [['superuser', `REVOKE ${other} FROM certlab_app`]],
      error: /unexpected memberships: certlab_app in /,
    },
    {
      name: 'an extra attribute',
      setup: [['superuser', 'ALTER ROLE certlab_app CREATEDB']],
      undo: [['superuser', 'ALTER ROLE certlab_app NOCREATEDB']],
      error: /unexpected attributes: certlab_app/,
    },
  ])('bootstrap.sql fails closed on $name', (failClosedCase) =>
    expectFailsClosed(bootstrap, failClosedCase),
  );

  it('readonly.sql creates certlab_readonly NOLOGIN, and the reset and the login let it connect', async () => {
    await readonly();
    await readonly();
    expect(
      await rows(
        admin,
        `SELECT rolcanlogin, rolinherit, rolsuper, rolcreaterole, rolcreatedb, rolreplication,
            rolbypassrls, rolpassword IS NOT NULL AS has_password
          FROM pg_authid WHERE rolname = 'certlab_readonly'`,
      ),
    ).toEqual([
      {
        rolcanlogin: false,
        rolinherit: false,
        rolsuper: false,
        rolcreaterole: false,
        rolcreatedb: false,
        rolreplication: false,
        rolbypassrls: false,
        has_password: true,
      },
    ]);

    // Stands in for the password reset in the Neon console, which keeps NOLOGIN.
    await admin.query(`ALTER ROLE certlab_readonly PASSWORD '${passwords.certlab_readonly}'`);
    await expect(connect('certlab_readonly', passwords.certlab_readonly)).rejects.toMatchObject({
      code: '28000',
    });
    await asOwner.query('ALTER ROLE certlab_readonly LOGIN');
    // A second run after the login keeps LOGIN.
    await readonly();
    asReadonly = await connect('certlab_readonly', passwords.certlab_readonly);

    expect(
      await rows(
        adminDb,
        `SELECT has_database_privilege('certlab_readonly', current_database(), 'CONNECT') AS connect,
            has_database_privilege('certlab_readonly', current_database(), 'CREATE') AS create,
            has_database_privilege('certlab_readonly', current_database(), 'TEMPORARY') AS temporary,
            has_schema_privilege('certlab_readonly', 'public', 'USAGE') AS schema_usage,
            has_schema_privilege('certlab_readonly', 'public', 'CREATE') AS schema_create,
            EXISTS (SELECT FROM pg_auth_members WHERE member = 'certlab_readonly'::regrole)
              AS member`,
      ),
    ).toEqual([
      {
        connect: true,
        create: false,
        temporary: false,
        schema_usage: true,
        schema_create: false,
        member: false,
      },
    ]);
  });

  it('certlab_readonly inspects the tables, columns and indexes of public with inspect-schema.sql', async () => {
    const inspect = async (client: pg.Client) => {
      const results = (await client.query(
        await roleSql('inspect-schema.sql'),
      )) as unknown as pg.QueryResult<{ table_name: string; column_name?: string }>[];
      return results.map((result) => result.rows);
    };
    const asReadonlySees = await inspect(asReadonly);
    // The same metadata as the superuser: nothing of public is hidden from the role.
    expect(await inspect(adminDb)).toEqual(asReadonlySees);

    const [tables = [], columns = [], indexes = []] = asReadonlySees;
    expect(tables.map((row) => row.table_name).sort()).toEqual(
      [...runtimeTables, 'stage_invite', 'owner_fixture'].sort(),
    );
    for (const table of [...runtimeTables, 'stage_invite']) {
      expect(
        columns.filter((row) => row.table_name === table).map((row) => row.column_name),
      ).toEqual(await columnsOf(table));
      expect(indexes.filter((row) => row.table_name === table)).not.toEqual([]);
    }
    // information_schema lists only the tables on which the role holds a privilege: none.
    expect(
      await rows(
        asReadonly,
        `SELECT table_name FROM information_schema.columns WHERE table_schema = 'public'`,
      ),
    ).toEqual([]);
  });

  it('certlab_readonly reads no row, writes nothing, runs no DDL and cannot become another role', async () => {
    for (const table of [...runtimeTables, 'stage_invite', 'owner_fixture']) {
      const [column = 'id'] = await columnsOf(table);
      for (const statement of [
        `SELECT * FROM public."${table}"`,
        `INSERT INTO public."${table}" DEFAULT VALUES`,
        `UPDATE public."${table}" SET "${column}" = "${column}" WHERE false`,
        `DELETE FROM public."${table}" WHERE false`,
        `TRUNCATE public."${table}"`,
      ]) {
        await expectDenied(asReadonly, statement);
      }
    }
    for (const statement of [
      'CREATE TABLE public.lab62_probe (id int)',
      'CREATE TEMP TABLE lab62_probe (id int)',
      'CREATE SCHEMA lab62_probe',
      'CREATE FUNCTION public.lab62_probe() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$',
      'CREATE INDEX lab62_probe ON "user" ("id")',
      'ALTER TABLE "user" ADD COLUMN lab62_probe int',
      'COMMENT ON TABLE "user" IS $$probe$$',
      'DROP TABLE "user"',
      'GRANT SELECT ON "user" TO certlab_readonly',
      'SET ROLE certlab_app',
      'SET ROLE certlab_migrator',
      `SET ROLE ${owner}`,
      'SET SESSION AUTHORIZATION certlab_migrator',
      'CREATE ROLE lab62_probe',
      'ALTER ROLE certlab_readonly CREATEROLE',
      'GRANT certlab_app TO certlab_readonly',
      'SELECT * FROM "drizzle"."__drizzle_migrations"',
      'SELECT rolpassword FROM pg_authid',
      'SELECT * FROM pg_statistic',
    ]) {
      await expectDenied(asReadonly, statement);
    }
    await expect(asReadonly.query(`CREATE DATABASE ${database}_probe`)).rejects.toMatchObject({
      code: '42501',
    });

    // The planner statistics of a column hold sample values; pg_stats shows none to the role.
    await asApp.query(
      `INSERT INTO "user" (id, name, email, updated_at)
        VALUES ('lab62-user', 'Probe', 'probe@example.test', now())`,
    );
    try {
      await asMigrator.query('ANALYZE "user"');
      expect(
        await rows(
          adminDb,
          `SELECT 1 FROM pg_stats WHERE schemaname = 'public' AND tablename = 'user'`,
        ),
      ).not.toEqual([]);
      expect(
        await rows(
          asReadonly,
          `SELECT 1 FROM pg_stats WHERE schemaname = 'public' AND tablename = 'user'`,
        ),
      ).toEqual([]);
    } finally {
      await asApp.query(`DELETE FROM "user" WHERE id = 'lab62-user'`);
    }
  });

  it('readonly.sql removes the database and schema privileges that the owner granted', async () => {
    await asOwner.query(`GRANT TEMPORARY, CREATE ON DATABASE ${database} TO certlab_readonly`);
    await asOwner.query('GRANT CREATE ON SCHEMA public TO certlab_readonly');
    await readonly();

    expect(
      await rows(
        adminDb,
        `SELECT has_database_privilege('certlab_readonly', current_database(), 'TEMPORARY') AS temporary,
            has_database_privilege('certlab_readonly', current_database(), 'CREATE') AS create,
            has_schema_privilege('certlab_readonly', 'public', 'CREATE') AS schema_create`,
      ),
    ).toEqual([{ temporary: false, create: false, schema_create: false }]);
  });

  it.each<FailClosedCase>([
    {
      name: 'a table privilege that certlab_migrator granted',
      setup: [['migrator', 'GRANT SELECT ON "user" TO certlab_readonly']],
      undo: [['migrator', 'REVOKE SELECT ON "user" FROM certlab_readonly']],
      error: /unexpected privileges: .*SELECT granted on relation "user"/,
    },
    {
      name: 'a column privilege',
      setup: [['migrator', 'GRANT SELECT ("email") ON "user" TO certlab_readonly']],
      undo: [['migrator', 'REVOKE SELECT ("email") ON "user" FROM certlab_readonly']],
      error: /unexpected privileges: .*SELECT granted on column "user"\.email/,
    },
    {
      name: 'a table privilege of PUBLIC',
      setup: [['migrator', 'GRANT SELECT ON "stage_invite" TO PUBLIC']],
      undo: [['migrator', 'REVOKE SELECT ON "stage_invite" FROM PUBLIC']],
      error: /unexpected privileges: .*SELECT on stage_invite/,
    },
    {
      name: 'a function that PUBLIC can execute in public',
      setup: [
        [
          'migrator',
          'CREATE FUNCTION public.lab62_fn() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$',
        ],
        ['migrator', 'GRANT EXECUTE ON FUNCTION public.lab62_fn() TO PUBLIC'],
      ],
      undo: [['migrator', 'DROP FUNCTION public.lab62_fn()']],
      error: /unexpected privileges: .*EXECUTE on function lab62_fn\(\)/,
    },
    {
      name: 'default privileges for the role',
      setup: [
        [
          'migrator',
          'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO certlab_readonly',
        ],
      ],
      undo: [
        [
          'migrator',
          'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE SELECT ON TABLES FROM certlab_readonly',
        ],
      ],
      error: /unexpected privileges: .*granted on default privileges of certlab_migrator/,
    },
    {
      name: 'global default privileges for PUBLIC',
      setup: [['owner', 'ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO PUBLIC']],
      undo: [['owner', 'ALTER DEFAULT PRIVILEGES REVOKE SELECT ON TABLES FROM PUBLIC']],
      error: /unexpected privileges: .*SELECT granted to PUBLIC by default privileges of \S+(;|$)/,
    },
    {
      name: 'default privileges for PUBLIC in public',
      setup: [
        ['owner', 'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO PUBLIC'],
      ],
      undo: [
        ['owner', 'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE SELECT ON TABLES FROM PUBLIC'],
      ],
      error:
        /unexpected privileges: .*SELECT granted to PUBLIC by default privileges of \S+ in schema public/,
    },
    {
      name: 'default EXECUTE for PUBLIC on functions in public',
      setup: [
        [
          'migrator',
          'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO PUBLIC',
        ],
      ],
      undo: [
        [
          'migrator',
          'ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC',
        ],
      ],
      error:
        /unexpected privileges: .*EXECUTE granted to PUBLIC by default privileges of certlab_migrator in schema public/,
    },
    {
      name: 'a TEMPORARY privilege of PUBLIC on the database',
      setup: [['owner', `GRANT TEMPORARY ON DATABASE ${database} TO PUBLIC`]],
      undo: [['owner', `REVOKE TEMPORARY ON DATABASE ${database} FROM PUBLIC`]],
      error: /unexpected privileges: .*TEMPORARY on database/,
    },
    {
      name: 'a schema outside public that PUBLIC can use',
      setup: [['owner', 'CREATE SCHEMA lab62_extra; GRANT USAGE ON SCHEMA lab62_extra TO PUBLIC']],
      undo: [['owner', 'DROP SCHEMA lab62_extra']],
      error: /unexpected privileges: .*USAGE on schema lab62_extra/,
    },
    {
      name: 'an object that the role owns',
      setup: [['superuser', 'ALTER TABLE public.owner_fixture OWNER TO certlab_readonly']],
      undo: [['superuser', `ALTER TABLE public.owner_fixture OWNER TO ${owner}`]],
      error: /unexpected privileges: .*owns relation owner_fixture/,
    },
    ...(['SELECT', 'UPDATE'] as const).map((privilege) => ({
      name: `${privilege} of PUBLIC on a large object`,
      setup: [
        ['owner', `SELECT lo_create(62001); GRANT ${privilege} ON LARGE OBJECT 62001 TO PUBLIC`],
      ] satisfies Step[],
      undo: [['owner', 'SELECT lo_unlink(62001)']] satisfies Step[],
      error: new RegExp(`unexpected privileges: .*${privilege} on large object 62001`),
    })),
    {
      name: 'USAGE on public with a grant option from another grantor',
      setup: [
        ['owner', `GRANT USAGE ON SCHEMA public TO ${other} WITH GRANT OPTION`],
        ['other', 'GRANT USAGE ON SCHEMA public TO certlab_readonly WITH GRANT OPTION'],
      ],
      undo: [['owner', `REVOKE USAGE ON SCHEMA public FROM ${other} CASCADE`]],
      error: /unexpected privileges: .*USAGE granted on schema public/,
    },
    {
      name: 'CONNECT with a grant option from another grantor',
      setup: [
        ['owner', `GRANT CONNECT ON DATABASE ${database} TO ${other} WITH GRANT OPTION`],
        ['other', `GRANT CONNECT ON DATABASE ${database} TO certlab_readonly WITH GRANT OPTION`],
      ],
      undo: [['owner', `REVOKE CONNECT ON DATABASE ${database} FROM ${other} CASCADE`]],
      error: new RegExp(`unexpected privileges: .*CONNECT granted on database ${database}`),
    },
    {
      name: 'a membership in another role',
      setup: [['superuser', `GRANT ${other} TO certlab_readonly`]],
      undo: [['superuser', `REVOKE ${other} FROM certlab_readonly`]],
      error: /certlab_readonly is a member of: /,
    },
    {
      name: 'an extra attribute',
      setup: [['superuser', 'ALTER ROLE certlab_readonly CREATEDB']],
      undo: [['superuser', 'ALTER ROLE certlab_readonly NOCREATEDB']],
      error: /certlab_readonly has unexpected attributes/,
    },
  ])('readonly.sql fails closed on $name', (failClosedCase) =>
    expectFailsClosed(readonly, failClosedCase),
  );

  it('readonly.sql accepts USAGE on public and CONNECT from another grantor without a grant option', async () => {
    await asOwner.query(`GRANT USAGE ON SCHEMA public TO ${other} WITH GRANT OPTION`);
    await asOwner.query(`GRANT CONNECT ON DATABASE ${database} TO ${other} WITH GRANT OPTION`);
    try {
      await runStep(['other', 'GRANT USAGE ON SCHEMA public TO certlab_readonly']);
      await runStep(['other', `GRANT CONNECT ON DATABASE ${database} TO certlab_readonly`]);
      await readonly();
    } finally {
      await asOwner.query(`REVOKE USAGE ON SCHEMA public FROM ${other} CASCADE`);
      await asOwner.query(`REVOKE CONNECT ON DATABASE ${database} FROM ${other} CASCADE`);
    }
  });

  it.each([
    {
      kind: 'large object',
      create: 'SELECT lo_create(62002)',
      alter: 'ALTER LARGE OBJECT 62002',
      drop: 'SELECT lo_unlink(62002)',
      error: /unexpected privileges: .*owns large object 62002/,
    },
    {
      kind: 'type',
      create: `CREATE TYPE public.lab62_type AS ENUM ('a')`,
      alter: 'ALTER TYPE public.lab62_type',
      drop: 'DROP TYPE public.lab62_type',
      error: /unexpected privileges: .*owns type lab62_type/,
    },
  ])(
    'readonly.sql fails while the role owns a $kind with no ACL, and passes once the owner changes',
    async ({ create, alter, drop, error }) => {
      await adminDb.query(create);
      try {
        await adminDb.query(`${alter} OWNER TO certlab_readonly`);
        await expect(readonly()).rejects.toThrow(error);
        await adminDb.query(`${alter} OWNER TO ${owner}`);
        await readonly();
      } finally {
        await adminDb.query(drop);
      }
    },
  );

  it('readonly.sql accepts the built-in defaults that a default privileges row keeps for PUBLIC', async () => {
    // The row starts from the built-in defaults: EXECUTE on functions for PUBLIC stays in it.
    await asOwner.query(`ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO ${other}`);
    try {
      const { rows } = await asOwner.query<{ public_execute: boolean }>(
        `SELECT bool_or(a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public_execute
         FROM pg_default_acl AS d, aclexplode(d.defaclacl) AS a WHERE d.defaclobjtype = 'f'`,
      );
      expect(rows[0]?.public_execute).toBe(true);
      await readonly();
    } finally {
      await asOwner.query(`ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM ${other}`);
    }
  });
});
