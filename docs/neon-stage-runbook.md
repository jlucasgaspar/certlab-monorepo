# Neon stage runbook

This runbook holds the approved parameters of the stage PostgreSQL project on Neon, how to handle its connections and how to verify it (roadmap phase 1.2). It applies the decisions in [stage-bootstrap.md](stage-bootstrap.md) and must not choose alternatives. A change to a decision is recorded there first. The project was created manually in the console; the record of its creation and of the verified evidence is archived in Linear (LAB-24; see [where to find it](../README.md#project-history-and-archived-records)).

The repository is public. This page contains no connection strings, hosts, project, branch or endpoint IDs, user names, passwords or account e-mail addresses. Keep those in the maintainer's password manager. See [Private identifiers](stage-bootstrap.md#private-identifiers).

## Responsibilities

- The **maintainer** runs every step that creates or changes a Neon resource, in the console. Agents never do.
- **Agents** guide the maintainer and review sanitized evidence. They never receive or store a connection string.
- Nothing here is managed by Terraform. See [Decisions](#decisions).

## Approved parameters

These values come from [stage-bootstrap.md](stage-bootstrap.md#region-and-database-parameters).

| Parameter           | Value                                                                    |
| ------------------- | ------------------------------------------------------------------------ |
| Plan                | Free                                                                     |
| Projects            | Exactly one, dedicated to the Certlab stage environment                  |
| Cloud and region    | AWS `aws-us-east-1`                                                      |
| PostgreSQL major    | 18                                                                       |
| Enabled services    | PostgreSQL only                                                          |
| Compute             | Smallest size the plan allows, with scale to zero (idle suspension) on   |
| Extra branches      | None. Only the default branch, named `stage`, exists                     |
| Runtime connection  | Pooled endpoint, used by Lambda from phase 1.4                           |
| Migration connection | Direct endpoint, used by migrations and operations that need a session  |

## Prerequisites

- A password manager entry holds the Neon account and the connection strings. Neon sits outside AWS, so the account does not depend on the AWS Organization.
- A client that speaks PostgreSQL over TLS is available for the verification, for example `psql` 18 or later.
- The project stays on plain PostgreSQL, with Neon Auth, the Data API, Functions, Object Storage and AI Gateway off, no paid plan, add-on, read replica or extra branch, and no proprietary extension ([PostgreSQL compatibility](stage-bootstrap.md#postgresql-compatibility)).

## Connections

1. Keep the **owner** credential of the database, and the direct and pooled connection strings, only in the password manager. The pooled host differs from the direct host in the console.
2. Label them: pooled for runtime, direct for migrations and operations that need a continuous session.
3. Do not paste any of them into chat, an issue, a pull request, a log, a screenshot, a GitHub secret or a file of the repository, and do not keep them in a local `.env` file: it is plaintext on disk. `.env.example` holds no database variable.

The stage consumers never use the owner credential. Each reads its own SSM `SecureString` parameter with its own least-privilege role ([Database roles](#database-roles)):

| Consumer | Parameter | Role and endpoint |
|---|---|---|
| Stage Lambda (LAB-54) | `/certlab/stage/database/runtime-url` | `certlab_app`, pooled |
| `Migrate the stage database` step of `Stage Terraform` | `/certlab/stage/database/migration-url` | `certlab_migrator`, direct |

The maintainer uses the owner credential only for the steps of this runbook that name it, from the password manager, and never stores it on disk.

## Verification

The maintainer runs the checks from their own machine, once with each connection string, with TLS required (`sslmode=require` or stronger). The queries are read-only and create no schema or data.

```sql
SELECT current_database(), current_user, version();
SHOW server_version_num;
```

Then run `\conninfo` in the same `psql` session. It reports the TLS protocol and cipher of the client connection. Do not use `pg_stat_ssl` for this check: Neon terminates client TLS at its proxy, so that view describes only the proxy-to-backend hop.

Expected results, for each of the pooled and the direct connection:

- `version()` reports PostgreSQL 18.
- `\conninfo` reports an SSL protocol and cipher for the client connection.
- The database and role are the ones noted in the password manager.

Then review in the Neon console: plan, region, PostgreSQL major, enabled services, compute size and scale to zero.

### Evidence to record

Put only this in the pull request or issue, with no host, ID, user or password:

| Check                                          | Result |
| ---------------------------------------------- | ------ |
| Plan is Free, one project                      |        |
| Region and cloud are `aws-us-east-1`           |        |
| PostgreSQL major is 18                         |        |
| Only PostgreSQL is enabled                     |        |
| Compute is minimal with scale to zero          |        |
| Pooled connection: TLS on, PostgreSQL 18       |        |
| Direct connection: TLS on, PostgreSQL 18       |        |
| Credentials stored in the private store        |        |

Do not take screenshots of connection dialogs. If a screenshot is useful, crop out every identifier.

## Handoff to phase 1.4

Phase 1.4 defines schema, roles and consumers. Until then this project only has the owner role and no schema.

- Create two roles: `certlab_app` for the runtime and `certlab_migrator` for migrations. Define grants from the access patterns of phase 1.4.
- Store each connection URL in SSM Parameter Store as a `SecureString`:
  - `/certlab/stage/database/runtime-url`: pooled URL of `certlab_app`.
  - `/certlab/stage/database/migration-url`: direct URL of `certlab_migrator`.
- The stage Lambda reads only `runtime-url`. The migration workflow, authenticated by OIDC, reads only `migration-url`. Give each its own IAM permission.
- Do not copy these URLs to GitHub secrets.
- Replace the initial owner credentials once the roles exist and are verified.
- If Terraform ever provisions these values, use Terraform 1.11 or later with `value_wo` fed by an ephemeral input ([Neon and secrets](stage-bootstrap.md#neon-and-secrets)).

LAB-52 implements this handoff: see [Database roles](#database-roles).

## Database roles

The roles, grants and parameters of phase 1.4 (LAB-52), for the [credentials per consumer](auth-contract.md#credentials-per-consumer) of the auth contract. The SQL is versioned apart from the migrations, in `apps/api/db/roles`, next to the schema whose tables it names. Drizzle applies only the files its journal lists, so these files never run as migrations.

| File | Runs as | When | What it does |
|---|---|---|---|
| `apps/api/db/roles/bootstrap.sql` | The database owner, by the maintainer | Once, before the first migration. Safe to run again | Creates `certlab_migrator` and `certlab_app` as `NOLOGIN` roles with a throwaway password that nobody sees, sets the database and `public` schema privileges, and fails when either role has an extra attribute, membership or privilege |
| `apps/api/db/roles/enable-login.sql` | The database owner, by the maintainer | Once, after the password reset in the console | Allows both roles to log in |
| `apps/api/db/roles/grants.sql` | `certlab_migrator`, in the [migration step](stage-api-deploy.md#migrations) of the pipeline | After every migration batch, in its own transaction. Safe to run again | Removes every table privilege of `certlab_app` on the tables of `certlab_migrator`, then grants the list in the file |
| `apps/api/db/roles/verify-grants.sql` | Any role, read-only; the migration step runs it as `certlab_migrator` | Right after `grants.sql` in every migration step, which fails when a check fails | One row per runtime privilege check; every `ok` must be true |

### Ownership and privileges

- **Status:** Proposed (LAB-52). No approved strategy existed. The maintainer approves it with the pull request, before the first bootstrap.
- `certlab_migrator` creates and owns every table, through the migrations. It has `CONNECT` and `CREATE` on the database and `USAGE` and `CREATE` on `public`. It cannot create roles or databases, become another role, or reach objects that it does not own, such as anything that the owner creates.
- `certlab_app` has `CONNECT` on the database and `USAGE` on `public`. It owns nothing, so it cannot create, alter or drop a table, and it cannot create a temporary table.
- `PUBLIC` keeps no privilege on the database or on `public`, and functions that the migrator creates are not executable by `PUBLIC`.
- Table privileges of `certlab_app`, from the access patterns of the [auth contract](auth-contract.md):

| Table | `certlab_app` | Why |
|---|---|---|
| `user`, `account`, `session`, `verification`, `rate_limit` | `SELECT`, `INSERT`, `UPDATE`, `DELETE` | Better Auth writes them at runtime: sign-up, sessions, reset, deletion and the shared rate-limit counter. No `TRUNCATE`, `REFERENCES` or `TRIGGER` |
| `stage_invite` | `SELECT` and `UPDATE (consumed_at)` | The admission hook reads an invite and consumes it with a conditional update. No `INSERT` or `DELETE`, and no update of any other column |
| Any other table | None | A new table stays closed until a reviewed change adds it to `grants.sql` |

Why this shape:

- **Grants after each migration, not default privileges.** `ALTER DEFAULT PRIVILEGES` would give a new table its runtime privileges as it is created, and so it would also give full DML on `stage_invite` until something revoked it. An explicit list fails closed instead: a table that a migration adds has no runtime privilege until it is listed, and `apps/api/test/db-roles.database.test.ts` fails when a table of the migrations is missing from the list. `grants.sql` revokes first, column privileges included, and then grants, so every run gives the same result.
- **The migrator runs the grants.** It owns the tables, so it is the role that can grant on them without a superuser (Neon has none). The migration step already holds its credential, and a failure there stops the run before the apply, so new code never runs before its grants.
- **`CREATE` on the database for the migrator.** The Drizzle migrator runs `CREATE SCHEMA IF NOT EXISTS` for its journal schema on every run, and PostgreSQL checks `CREATE` on the database before it checks whether the schema exists. The residual scope is that the migrator can create other schemas and install trusted extensions in this database. The runtime cannot reach either.
- **SQL, not the console, creates the roles.** Neon adds roles created in the console, API or CLI to `neon_superuser`. A role created with SQL is not a member, and `bootstrap.sql` refuses to continue when either role has a membership or an extra attribute.
- **The password follows the Neon flow for a restricted role.** Neon resets only the password of a role that already has one, and a password set in SQL stays in `pg_stat_statements` and in the statement history ([Neon roles](https://neon.com/docs/manage/roles#create-a-restricted-role-without-exposing-its-password)). So `bootstrap.sql` creates each role `NOLOGIN` with a throwaway password that the database generates inside a `DO` block: it is in no statement text and nobody knows it. The console reset replaces it and keeps `NOLOGIN`, and `enable-login.sql` then allows the login.
- **A role that already exists is checked, not trusted.** `bootstrap.sql` revokes every database and `public` privilege that the owner granted to the two roles and grants its own. A privilege that another role granted cannot be revoked by the owner, so the file then checks the effective privileges on the database and on `public`, and fails when either role holds a direct grant on anything that `certlab_migrator` does not own (another database or schema, a relation or one of its columns, a function, a language, a foreign server, a tablespace, a parameter, a large object or default privileges), or when `certlab_app` owns an object.

### Maintainer procedure

Run these steps in this order. Steps 1 to 3 touch only Neon and SSM and can happen while the pull request is in review. Steps 4 and 5 are tied to the merge.

1. **Create the roles.** From a checkout of the reviewed commit, open `psql` as the owner on the direct endpoint of the `stage` branch, connected to the application database, with the connection string from the password manager and never in the shell history or a file of the repository. Run `psql -X -v ON_ERROR_STOP=1 -1 -f apps/api/db/roles/bootstrap.sql`. Use `psql`, not the SQL Editor, and do not create the roles in the console. Both roles now exist as `NOLOGIN`.
2. **Set the passwords and allow the login.** In the Neon console, on the `stage` branch, reset the password of `certlab_app` and of `certlab_migrator` and keep each one in the password manager. Do not set a password with SQL: Neon rejects `\password`, and an `ALTER ROLE ... PASSWORD` statement stays in `pg_stat_statements` and in the SQL Editor history. Then run `apps/api/db/roles/enable-login.sql` as in step 1, and `bootstrap.sql` again: it must succeed, which shows that neither role gained a membership, an attribute or a privilege.
3. **Create the two parameters.** The inline deny of [No secret values for the read profile](stage-bootstrap.md#no-secret-values-for-the-read-profile) must already be on `certlab-stage-read` (its step 1). Then, in this order:
   1. **Create them with a non-secret value.** In the AWS console, as `admin` with `certlab-stage-read-write` on `certlab-stage`: **Systems Manager → Parameter Store → Create parameter**, tier Standard, type `SecureString`, KMS key `alias/aws/ssm`, the [standard tags](stage-bootstrap.md#naming-and-tags) with `managed-by = manual`, no description with a host or user, and the value `not-a-secret`, for `/certlab/stage/database/runtime-url` and `/certlab/stage/database/migration-url`.
   2. **Prove the deny on them.** Run step 2 of [No secret values for the read profile](stage-bootstrap.md#no-secret-values-for-the-read-profile): the `metadata:` line and five `denied:` lines. Stop on any `FAIL`.
   3. **Store the credentials.** Edit each parameter and replace `not-a-secret` with its value:
      - `/certlab/stage/database/runtime-url`: the **pooled** URL of `certlab_app`, with TLS required.
      - `/certlab/stage/database/migration-url`: the **direct** URL of `certlab_migrator`, with TLS required.

      Paste each value into the console field only. Never pass it on a command line.

   4. **Check the final setup.** Run step 3 of the same section, which reads no value: the metadata, the provisioned deny and the simulated `explicitDeny` of both parameters. Do it before step 4 below.
4. **Apply the IAM policies in the console, right before the merge.** Two inline policies change, and the CI role can change neither:
   - CI role `stage-certlab-ci-deploy`: render the document from the head of the pull request and apply it as [Apply a policy change in the console](github-oidc-runbook.md#apply-a-policy-change-in-the-console-administrator) describes. It adds `ReadMigrationDatabaseUrl`.
   - Execution role `stage-certlab-api`, inline policy `stage-certlab-api`: replace it with the document in [Execution role and bootstrap](stage-api-deploy.md#execution-role-and-bootstrap). It adds `ReadRuntimeDatabaseUrl`.

   Then merge at once. Between this console change and the merge, no other pull request merges: its push run would plan the old documents as an update of console-managed IAM, and the [deletion guard](stage-api-deploy.md#deletion-guard) would fail it. A pull request that also changes the CI policy, such as LAB-50, merges first with its own console window; this pull request is then updated from `main`, and its document is rendered again from the updated head.
5. **Confirm the push run.** The `Stage Terraform` run of the merge must pass the plan guard with `no-op` for the two policies.
6. **Verify each consumer**, with the evidence below.
7. **Replace the owner credentials.** Remove the owner connection strings from the local `.env` and any other local copy, reset the owner password in the Neon console, and keep the new one only in the password manager. Record the date of the reset, not the password.

### Hand-offs

- **LAB-53** runs `grants.sql` and then `verify-grants.sql` as `certlab_migrator` in the [migration step](stage-api-deploy.md#migrations), right after the migrator and before the second tip check, and fails the run when either fails or a check is false. `grants.sql` names the tables, so it fails before the first migration; the table evidence below comes from the first authorized run that migrates, or from the two parts of [Migration evidence](stage-api-deploy.md#migration-evidence) when that run did not pass `verify-grants.sql`.
- **LAB-54** reads `runtime-url` in the Lambda. Its maintainer command issues invites, which `certlab_app` cannot do. The Neon owner can: it is a member of `neon_superuser`, which holds `pg_write_all_data`, so it writes `stage_invite` without a grant even though `certlab_migrator` owns it. LAB-54 decided that the command uses the owner credential. After step 7 the maintainer takes the new owner password from the password manager for each invite run and passes the direct URL, with TLS required, to that one command as [Stage invites](../apps/api/README.md#stage-invites) shows: read at a prompt without echo, never typed on the command line, so neither a local file nor the shell history keeps it.
- **Tests.** `apps/api/test/db-roles.database.test.ts` checks the four files in a disposable PostgreSQL with the real migrations: the owner without superuser runs the bootstrap, a password reset and `enable-login.sql` follow, `certlab_migrator` applies the migrations with the Drizzle migrator and runs the grants, `verify-grants.sql` passes, each role tries what it may and may not do, and `bootstrap.sql` fails closed on an extra attribute, membership, grant or owned object. It runs in `pnpm test` with the PostgreSQL service of the CI `Test` job, where a missing database URL fails it ([Database tests](../apps/api/README.md#database-tests)).

### Evidence to record

Only booleans, counts and dates. No host, user name beyond the two role names, URL, password or ARN with an account ID.

| Check | How | Expected |
|---|---|---|
| Roles exist with no membership, extra attribute or extra privilege | Step 2, second run of `bootstrap.sql` | It succeeds |
| `certlab_app` connects through the pooled endpoint | `SELECT current_user = 'certlab_app', has_database_privilege(current_database(), 'CREATE'), has_schema_privilege('public', 'CREATE');` with the pooled URL | `t`, `f`, `f` |
| `certlab_migrator` connects through the direct endpoint | `SELECT current_user = 'certlab_migrator', has_database_privilege(current_database(), 'CREATE'), has_schema_privilege('public', 'CREATE');` with the direct URL | `t`, `t`, `t` |
| The Lambda role reads only its parameter | IAM policy simulator for role `stage-certlab-api`, action `ssm:GetParameter`, on each of the two parameter ARNs | `allowed` for `runtime-url`, `implicitDeny` for `migration-url` |
| The CI role reads only its parameter | IAM policy simulator for role `stage-certlab-ci-deploy`, same action and ARNs | `allowed` for `migration-url`, `implicitDeny` for `runtime-url` |
| The parameters are SecureString with `aws/ssm` | Parameter Store list | Both `SecureString`, key `alias/aws/ssm` |
| The agent profile cannot read a value | Step 2 of [No secret values for the read profile](stage-bootstrap.md#no-secret-values-for-the-read-profile), while both parameters hold `not-a-secret` | The `metadata:` line and five `denied:` lines |
| The deny still applies after the credentials are stored | Step 3 of the same section, which reads no value | Two `metadata:` lines, the `policy:` line and two `simulated explicitDeny:` lines |
| Runtime table privileges, after the first migration | The log of the `Migrate the stage database` step of the first authorized `Stage Terraform` run that migrates. When a run that may have applied the migration did not pass `verify-grants.sql`, the check closes in two parts, a later verification run and the run that proved the application, as [Migration evidence](stage-api-deploy.md#migration-evidence) describes. Nobody reads the migrator credential | `verify-grants.sql: 54 checks, 0 failed` |
| Owner password reset | Neon console | Date only |

`verify-grants.sql` checks each privilege on its own (`has_table_privilege` with a list is true when any one is held). A forbidden privilege that also exists per column (`INSERT` on `stage_invite`, `REFERENCES` on every table) is checked with `has_any_column_privilege`, `MAINTAIN` is among the denied ones, and `UPDATE` is checked on every column of `stage_invite` with `has_column_privilege`: only `consumed_at` may be updated.

The real reads happen in the tickets that use them: the migration step of LAB-53 reads `migration-url`, and the Lambda of LAB-54 reads `runtime-url`. Each records that the read succeeded, never the value.

## Decisions

| Decision                                       | Reason                                                                                                  | Review when                                                                                                          |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Create the project in the console, not in Terraform | The `neondatabase/neon` provider is beta and needs an extra `NEON_API_KEY`. One long-lived project does not justify that risk | The provider is stable, or Certlab needs more than one Neon project, or preview branches are approved |
| Use SSM `SecureString`, not Secrets Manager, in stage | Stage needs no automatic rotation or cross-account access, and Secrets Manager adds cost             | Automatic rotation, production controls or cross-account access are required                                        |

## Periodic review

The review of the plan, the enabled services and the owner credentials runs before each roadmap phase wrap-up and when phase 1.4 replaces the initial credentials, as a recurring checklist in the issue tracker. It records only the date and the outcome. The project is listed in the external services inventory of [repository-security.md](repository-security.md#external-services-inventory).
