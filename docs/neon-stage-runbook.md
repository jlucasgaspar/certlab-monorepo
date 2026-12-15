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

1. Keep the **direct** and the **pooled** connection strings in the password manager. The pooled host differs from the direct host in the console.
2. Label them: pooled for runtime, direct for migrations and operations that need a continuous session.
3. Do not paste either string into chat, an issue, a pull request, a log or a screenshot.

The password manager is the durable copy. A local `.env` file at the repository root is an optional convenience, and a weaker one: it is plaintext on disk and holds the stage owner credentials, which can do anything in the database.

- Keep in it only the connection the current task needs. Prefer the pooled one; add the direct one only while running migrations, and remove it afterwards. Leave it empty until a local consumer exists (phase 1.4).
- It is git-ignored (only `.env.example`, with empty values, is versioned) and must never be committed, copied to GitHub secrets or shared.
- A local deny rule for the agent client (for example `Read(./.env)` in the ignored `.claude/settings.local.json`) is one mitigation layer, not isolation. It covers the built-in file tools and recognized shell file commands such as `cat` or `head`. It does not block indirect reads, such as `grep -r` run from the directory that holds the file or a script that opens the file itself, and other processes with workspace access can still read it. Enforcing the restriction for shell commands needs the agent client's OS-level sandbox with filesystem read restrictions (see the client's sandbox settings). Do not rely on the deny rule alone.
- Phase 1.4 replaces these credentials with least-privilege roles, and the URLs move to SSM `SecureString`. Rotate the owner password then, or sooner if the file may have been exposed.

These initial credentials belong to the owner role. They are replaced by least-privilege roles in phase 1.4.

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

## Decisions

| Decision                                       | Reason                                                                                                  | Review when                                                                                                          |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Create the project in the console, not in Terraform | The `neondatabase/neon` provider is beta and needs an extra `NEON_API_KEY`. One long-lived project does not justify that risk | The provider is stable, or Certlab needs more than one Neon project, or preview branches are approved |
| Use SSM `SecureString`, not Secrets Manager, in stage | Stage needs no automatic rotation or cross-account access, and Secrets Manager adds cost             | Automatic rotation, production controls or cross-account access are required                                        |

## Periodic review

The review of the plan, the enabled services and the owner credentials runs before each roadmap phase wrap-up and when phase 1.4 replaces the initial credentials, as a recurring checklist in the issue tracker. It records only the date and the outcome. The project is listed in the external services inventory of [repository-security.md](repository-security.md#external-services-inventory).
