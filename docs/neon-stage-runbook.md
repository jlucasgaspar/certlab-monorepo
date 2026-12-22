# Neon stage runbook

The stage PostgreSQL project on Neon: approved parameters, connections, database roles and how to verify them. It applies the decisions in [stage-bootstrap.md](stage-bootstrap.md) and chooses no alternative. Nothing here is managed by Terraform ([Decisions](#decisions)).

The repository is public. No connection string, host, project, branch or endpoint ID, user name, password or account e-mail goes here: keep them in the maintainer's password manager ([Private identifiers](stage-bootstrap.md#private-identifiers)).

- **Maintainer:** runs every step that creates or changes a Neon resource, in the console.
- **Agents:** guide and review sanitized evidence. They never receive or store a connection string.

## Approved parameters

From [stage-bootstrap.md](stage-bootstrap.md#region-and-database-parameters).

| Parameter            | Value                                                                  |
| -------------------- | ---------------------------------------------------------------------- |
| Plan                 | Free                                                                   |
| Projects             | Exactly one, dedicated to the Certlab stage environment                |
| Cloud and region     | AWS `aws-us-east-1`                                                    |
| PostgreSQL major     | 18                                                                     |
| Enabled services     | PostgreSQL only                                                        |
| Compute              | Smallest size the plan allows, with scale to zero (idle suspension) on |
| Extra branches       | None. Only the default branch, named `stage`, exists                   |
| Runtime connection   | Pooled endpoint, used by Lambda                                        |
| Migration connection | Direct endpoint, used by migrations and session operations             |

Plain PostgreSQL only: Neon Auth, the Data API, Functions, Object Storage and AI Gateway off; no paid plan, add-on, read replica, extra branch or proprietary extension ([PostgreSQL compatibility](stage-bootstrap.md#postgresql-compatibility)).

## Connections

1. Keep the **owner** credential and the direct and pooled connection strings only in the password manager.
2. Label them: pooled for runtime, direct for migrations and session operations.
3. Never paste them into chat, an issue, a pull request, a log, a screenshot, a GitHub secret or a repository file, and never keep them in a local `.env`. `.env.example` holds no database variable.

Stage consumers never use the owner credential. Each reads its own SSM `SecureString` with its own least-privilege [role](#database-roles):

| Consumer | Parameter | Role and endpoint |
| --- | --- | --- |
| Stage Lambda | `/certlab/stage/database/runtime-url` | `certlab_app`, pooled |
| `Migrate the stage database` step of `Stage Terraform` | `/certlab/stage/database/migration-url` | `certlab_migrator`, direct |
| Agents, through the maintainer's local PostgreSQL MCP | No SSM parameter: the OS credential store of the maintainer's machine ([PostgreSQL MCP](maintainer-local-setup.md#postgresql-mcp-stage-metadata)) | `certlab_readonly`, pooled |

The maintainer uses the owner credential only for the steps here that name it, from the password manager, never stored on disk.

## Verification

From the maintainer's machine, once with each connection string, with TLS required (`sslmode=require` or stronger). Read-only:

```sql
SELECT current_database(), current_user, version();
SHOW server_version_num;
```

Then `\conninfo` in the same `psql` session (not `pg_stat_ssl`: Neon terminates client TLS at its proxy). Expected for both connections:

- `version()` reports PostgreSQL 18.
- `\conninfo` reports an SSL protocol and cipher.
- The database and role match the password manager.

Then check in the Neon console: plan, region, PostgreSQL major, enabled services, compute size and scale to zero.

### Evidence to record

Only this, with no host, ID, user or password. No screenshots of connection dialogs.

| Check                                    | Result |
| ---------------------------------------- | ------ |
| Plan is Free, one project                |        |
| Region and cloud are `aws-us-east-1`     |        |
| PostgreSQL major is 18                   |        |
| Only PostgreSQL is enabled               |        |
| Compute is minimal with scale to zero    |        |
| Pooled connection: TLS on, PostgreSQL 18 |        |
| Direct connection: TLS on, PostgreSQL 18 |        |
| Credentials stored in the private store  |        |

## Handoff to phase 1.4

Delivered. The rules that stay:

- Two roles: `certlab_app` for the runtime (pooled) and `certlab_migrator` for migrations (direct).
- Each URL lives in its own SSM `SecureString`: `/certlab/stage/database/runtime-url` and `/certlab/stage/database/migration-url`. Each consumer reads only its own. Neither goes to GitHub secrets.
- If Terraform ever provisions these values, use Terraform 1.11 or later with `value_wo` fed by an ephemeral input ([Neon and secrets](stage-bootstrap.md#neon-and-secrets)).

## Database roles

Roles, grants and parameters for the [credentials per consumer](auth-contract.md#credentials-per-consumer). The SQL lives in `apps/api/db/roles`, apart from the migrations: Drizzle never runs it.

| File | Runs as | When | What it does |
| --- | --- | --- | --- |
| `apps/api/db/roles/bootstrap.sql` | Database owner, by the maintainer | Once, before the first migration. Safe to rerun | Creates `certlab_migrator` and `certlab_app` as `NOLOGIN` with a throwaway password, sets database and `public` privileges, fails on any extra attribute, membership or privilege |
| `apps/api/db/roles/enable-login.sql` | Database owner, by the maintainer | Once, after the console password reset | Allows both roles to log in |
| `apps/api/db/roles/grants.sql` | `certlab_migrator`, in the [migration step](stage-api-deploy.md#migrations) | After every migration batch, own transaction. Safe to rerun | Revokes every table privilege of `certlab_app` on the migrator's tables, then grants the list in the file |
| `apps/api/db/roles/verify-grants.sql` | Any role, read-only; the migration step runs it as `certlab_migrator` | Right after `grants.sql`; the step fails on any failed check | One row per runtime privilege check; every `ok` must be true |
| `apps/api/db/roles/readonly.sql` | Database owner, by the maintainer | Once, after `bootstrap.sql`. Safe to rerun | Creates `certlab_readonly` as `NOLOGIN` with a throwaway password, grants `CONNECT` and `USAGE` on `public` only, fails on anything more ([Read-only metadata role](#read-only-metadata-role)) |
| `apps/api/db/roles/inspect-schema.sql` | `certlab_readonly`, read-only | Whenever an agent inspects the schema | The tables, columns and indexes of `public`, from the system catalogs |

### Ownership and privileges

- `certlab_migrator` creates and owns every table through the migrations. `CONNECT` and `CREATE` on the database, `USAGE` and `CREATE` on `public`. It cannot create roles or databases, become another role, or reach objects it does not own.
- `certlab_app` has `CONNECT` on the database and `USAGE` on `public`. It owns nothing: no create, alter or drop of a table, no temporary table.
- `PUBLIC` keeps no privilege on the database or `public`. Functions the migrator creates are not executable by `PUBLIC`.

| Table | `certlab_app` |
| --- | --- |
| `user`, `account`, `session`, `verification`, `rate_limit` | `SELECT`, `INSERT`, `UPDATE`, `DELETE`. No `TRUNCATE`, `REFERENCES` or `TRIGGER` |
| `stage_invite` | `SELECT` and `UPDATE (consumed_at)` only |
| Any other table | None, until a reviewed change adds it to `grants.sql` |

Rules behind this shape:

- **Explicit grants after each migration, never default privileges.** A new table stays closed until listed. `apps/api/test/db-roles.database.test.ts` fails when a migrated table is missing from the list.
- **The migrator runs the grants.** It owns the tables (Neon has no superuser). A failure stops the run before the apply.
- **The migrator has `CREATE` on the database** because the Drizzle migrator runs `CREATE SCHEMA IF NOT EXISTS` for its journal on every run. The runtime cannot create schemas.
- **Roles are created with SQL, never in the console.** Neon adds console-created roles to `neon_superuser`. `bootstrap.sql` refuses any membership or extra attribute.
- **Passwords only through the console reset.** A password set in SQL stays in `pg_stat_statements` and the statement history ([Neon roles](https://neon.com/docs/manage/roles#create-a-restricted-role-without-exposing-its-password)).
- **An existing role is checked, not trusted.** `bootstrap.sql` fails when either role holds a direct grant on anything `certlab_migrator` does not own, or when `certlab_app` owns an object.

### Maintainer procedure

In this order. Steps 1 to 3 touch only Neon and SSM and can run during review. Steps 4 and 5 are tied to the merge.

1. **Create the roles.** From a checkout of the reviewed commit, open `psql` as the owner on the direct endpoint of `stage`, application database, with the connection string from the password manager (never in shell history or a repository file). Run `psql -X -v ON_ERROR_STOP=1 -1 -f apps/api/db/roles/bootstrap.sql`. Use `psql`, not the SQL Editor or the console.
2. **Set the passwords and allow the login.** In the Neon console, on `stage`, reset the passwords of `certlab_app` and `certlab_migrator` and keep each in the password manager. Never `\password` or `ALTER ROLE ... PASSWORD`. Run `apps/api/db/roles/enable-login.sql` as in step 1, then `bootstrap.sql` again: it must succeed.
3. **Create the two parameters.** The inline deny of [No secret values for the read profile](stage-bootstrap.md#no-secret-values-for-the-read-profile) must already be on `certlab-stage-read` (its step 1). Then:
   1. **Create them with a non-secret value.** AWS console, `admin` with `certlab-stage-read-write` on `certlab-stage`: **Systems Manager → Parameter Store → Create parameter**, tier Standard, `SecureString`, KMS key `alias/aws/ssm`, the [standard tags](stage-bootstrap.md#naming-and-tags) with `managed-by = manual`, no description with a host or user, value `not-a-secret`, for `/certlab/stage/database/runtime-url` and `/certlab/stage/database/migration-url`.
   2. **Prove the deny on them.** [Step 2 of the read profile deny](../commands/stage-read-profile-deny.md#step-2-prove-the-deny): the `metadata:` line and five `denied:` lines. Stop on any `FAIL`.
   3. **Store the credentials.** Edit each parameter, in the console field only, never on a command line:
      - `/certlab/stage/database/runtime-url`: the **pooled** URL of `certlab_app`, TLS required.
      - `/certlab/stage/database/migration-url`: the **direct** URL of `certlab_migrator`, TLS required.
   4. **Check the final setup.** Step 3 of the same section (reads no value), before step 4 below.
4. **Apply the IAM policies in the console, right before the merge.** The CI role can change neither:
   - CI role `stage-certlab-ci-deploy`: render from the pull request head and [apply it](github-oidc-runbook.md#apply-a-policy-change-in-the-console-administrator). Adds `ReadMigrationDatabaseUrl`.
   - Execution role `stage-certlab-api`, inline policy `stage-certlab-api`: replace it with the document in [Execution role and bootstrap](stage-api-deploy.md#execution-role-and-bootstrap). Adds `ReadRuntimeDatabaseUrl`.

   Merge at once. No other pull request merges in between, or its push run fails the [deletion guard](stage-api-deploy.md#deletion-guard). If another pull request also changes the CI policy, it merges first; then render this one again.

5. **Confirm the push run.** The merge run passes the plan guard with `no-op` for the two policies.
6. **Verify each consumer** with the evidence below.
7. **Replace the owner credentials.** Remove the owner connection strings from any local copy, reset the owner password in the Neon console, keep the new one only in the password manager. Record the date only.

### Hand-offs

- **Migration step.** Runs `grants.sql` and then `verify-grants.sql` as `certlab_migrator` right after the migrator ([Migrations](stage-api-deploy.md#migrations)) and fails on any failure or false check. Table evidence: [Migration evidence](stage-api-deploy.md#migration-evidence).
- **Stage invites.** `certlab_app` cannot issue invites. The invite command uses the owner credential (a member of `neon_superuser`, which holds `pg_write_all_data`). For each run, take the owner password from the password manager and pass the direct URL, TLS required, at a prompt without echo, as [Stage invites](../apps/api/README.md#stage-invites) shows.
- **Tests.** `apps/api/test/db-roles.database.test.ts` checks the four files in a disposable PostgreSQL with the real migrations, including that `bootstrap.sql` fails closed. It runs in `pnpm test` with the CI `Test` job's PostgreSQL ([Database tests](../apps/api/README.md#database-tests)).

### Read-only metadata role

`certlab_readonly` lets agents inspect the migrated schema of stage: the tables, columns and indexes of `public`. It reads no row.

- **Privileges.** `CONNECT` on the database and `USAGE` on `public`, nothing else: no privilege on a table, column, sequence or function, no `CREATE` or `TEMPORARY`, no membership, no extra attribute. It cannot write the tables of the application, run DDL on objects, become another role or use a schema other than `public`. Like every PostgreSQL role, it can change its own session defaults (`ALTER ROLE certlab_readonly SET ...`) and create large objects of its own (`lo_from_bytea`, which `PUBLIC` executes in `pg_catalog` and only a superuser can revoke, which the owner of stage is not); the maintainer accepted both limits for the MVP, since they read no row and grant nothing. A large object that it creates fails the next run of `readonly.sql`. The system catalogs stay readable, as for every role: they hold metadata, not application rows, and `pg_stats` hides the sample values of columns it cannot read.
- **Checked, not trusted.** `readonly.sql` fails when the role holds anything more, through a direct grant, an owned object, default privileges or `PUBLIC`, including default privileges for `PUBLIC` (global or in `public`) that would open tables created later. Its error lists what to revoke.
- **Catalog, not `information_schema`.** The `information_schema` views list only tables on which a role holds a privilege, so they list nothing here. Use `inspect-schema.sql`, or a tool built on `pg_catalog`.
- **No other role for this access.** Never the owner, `certlab_app` or `certlab_migrator`.
- **Tests.** `apps/api/test/db-roles.database.test.ts` runs `readonly.sql` and `inspect-schema.sql` in the same disposable PostgreSQL: the role sees the same metadata as a superuser, every read of a row, write, DDL and change of role is refused, and `readonly.sql` fails closed on each extra privilege.

**Maintainer procedure.** No pull request merge or AWS change is tied to it:

1. **Create the role.** As in [step 1](#maintainer-procedure), as the owner on the direct endpoint: `psql -X -v ON_ERROR_STOP=1 -1 -f apps/api/db/roles/readonly.sql`.
2. **Set the password and allow the login.** In the Neon console, on `stage`, reset the password of `certlab_readonly`. Store the **pooled** URL of `certlab_readonly`, TLS required, only in the OS credential store of your machine ([PostgreSQL MCP](maintainer-local-setup.md#postgresql-mcp-stage-metadata)). Then, as the owner, `psql -X -v ON_ERROR_STOP=1 -c 'ALTER ROLE certlab_readonly LOGIN'`, and run `readonly.sql` again: it must succeed.
3. **Connect the MCP** as [PostgreSQL MCP](maintainer-local-setup.md#postgresql-mcp-stage-metadata) describes.
4. **Record the evidence** below.

| Check | How | Expected |
| --- | --- | --- |
| The role holds nothing more | Second run of `readonly.sql` in step 2 | It succeeds |
| The role connects and inspects | `inspect-schema.sql` through the MCP | Table count, column count and index count of `public`, matching the latest migration |
| The role reads no row | `SELECT count(*) FROM "user";` through the MCP | `permission denied for table user` |

### Evidence to record

Only booleans, counts and dates. No host, user name beyond the two role names, URL, password or ARN with an account ID.

| Check | How | Expected |
| --- | --- | --- |
| Roles have no membership, extra attribute or privilege | Step 2, second run of `bootstrap.sql` | It succeeds |
| `certlab_app` connects through the pooled endpoint | `SELECT current_user = 'certlab_app', has_database_privilege(current_database(), 'CREATE'), has_schema_privilege('public', 'CREATE');` with the pooled URL | `t`, `f`, `f` |
| `certlab_migrator` connects through the direct endpoint | `SELECT current_user = 'certlab_migrator', has_database_privilege(current_database(), 'CREATE'), has_schema_privilege('public', 'CREATE');` with the direct URL | `t`, `t`, `t` |
| The Lambda role reads only its parameter | IAM policy simulator, role `stage-certlab-api`, `ssm:GetParameter`, both parameter ARNs | `allowed` for `runtime-url`, `implicitDeny` for `migration-url` |
| The CI role reads only its parameter | IAM policy simulator, role `stage-certlab-ci-deploy`, same action and ARNs | `allowed` for `migration-url`, `implicitDeny` for `runtime-url` |
| The parameters are SecureString with `aws/ssm` | Parameter Store list | Both `SecureString`, key `alias/aws/ssm` |
| The agent profile cannot read a value | [Step 2 of the read profile deny](../commands/stage-read-profile-deny.md#step-2-prove-the-deny), while both hold `not-a-secret` | The `metadata:` line and five `denied:` lines |
| The deny applies after the credentials are stored | Step 3 of the same section | Two `metadata:` lines, the `policy:` line and two `simulated explicitDeny:` lines |
| Runtime table privileges, after the first migration | Log of `Migrate the stage database` in the first authorized run that migrates; for a run that did not pass `verify-grants.sql`, see [Migration evidence](stage-api-deploy.md#migration-evidence). Nobody reads the migrator credential | `verify-grants.sql: 54 checks, 0 failed` |
| Owner password reset | Neon console | Date only |

`verify-grants.sql` checks each privilege on its own: per-column privileges with `has_any_column_privilege`, `MAINTAIN` among the denied ones, and `UPDATE` on every column of `stage_invite` with `has_column_privilege` (only `consumed_at` may be updated).

## Decisions

| Decision | Reason | Review when |
| --- | --- | --- |
| Create the project in the console, not in Terraform | The `neondatabase/neon` provider is beta and needs an extra `NEON_API_KEY` | The provider is stable, more than one Neon project, or preview branches are approved |
| SSM `SecureString`, not Secrets Manager, in stage | No rotation or cross-account access needed; Secrets Manager costs more | Rotation, production controls or cross-account access are required |

## Periodic review

Before each roadmap phase wrap-up, review the plan, the enabled services and the owner credentials, as a recurring checklist in the issue tracker. Record only the date and the outcome. The project is in the [external services inventory](repository-security.md#external-services-inventory).
