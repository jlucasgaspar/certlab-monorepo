# Stage API deploy runbook

Deploy, confirm, diagnose and recover the API in stage. Every merge to `main` deploys it through `Stage Terraform`; you only act here when a run fails, a manual dispatch is needed, or the maintainer changes a console-managed piece.

| I need to… | Go to |
|---|---|
| Know what a merge deploys and in which order | [Automatic deploy runbook](#automatic-deploy-runbook) |
| Confirm that a deploy worked | [Confirm the result](#confirm-the-result) |
| Understand a failed run | [Diagnosis](#diagnosis) |
| Undo a bad deploy | [Roll back](#roll-back) |
| Get past the deletion guard | [Delete and recreate a resource](#delete-and-recreate-a-resource) or [Forget a resource](#forget-a-resource) |
| Fix a failed migration | [Migration failure and resume](#migration-failure-and-resume) |
| Change a console-managed IAM piece | [Execution role and bootstrap](#execution-role-and-bootstrap) |
| Replace the certificate, classify an uncertain migration, or stop managing an alarm | [Appendix](#appendix-rare-recovery-procedures) |

**Code:** `infra/envs/stage`, `apps/api/scripts/package-lambda.mjs`, `.github/workflows/stage-terraform.yml` and `scripts/`. **Decisions:** [ADR-0003](adr/0003-backend-typescript-hono.md) and [ADR-0006](adr/0006-infrastructure-aws-terraform.md). **Related:** the CI identity and its IAM matrix in [github-oidc-runbook.md](github-oidc-runbook.md#phase-13-permission-matrix), the pull request checks in [ci.md](ci.md), naming and tags in [stage-bootstrap.md](stage-bootstrap.md#naming-and-tags). The history of the first deploy and of the domain rollout is archived in Linear (LAB-33 and LAB-37; [where to find it](../README.md#project-history-and-archived-records)).

## Access and risks

- **Maintainer:** every console change in AWS and Cloudflare, approvals and merges, as `admin` with `certlab-stage-read-write` on `certlab-stage`.
- **Agents:** read-only, with the `certlab-stage-read` profile ([maintainer-local-setup.md](maintainer-local-setup.md#aws-cli-profile)). Agents never change AWS.
- **Every merge to `main` applies at once.** A change that needs a console step goes to the console right before its merge.
- **The repository is public.** Use placeholders such as `<account-id>` and never replace them in the repository, an issue or a pull request. The account ID, the HTTP API id, `execute-api` host names and the state bucket name stay out of logs and evidence. The domain `certlab.app` is public ([design.md, Domain](design.md#61-domain)).

## Summary of decisions

| Topic | Decision |
|---|---|
| Runtime | Lambda `nodejs26.x`, `arm64`; esbuild target `node26`; Node.js 26 locally (`.nvmrc`). If the pinned provider rejects a runtime, update the provider and its lock file, not the runtime. |
| Artifact | One ESM bundle in a deterministic zip, built in the run, referenced by Terraform with `filename` and `source_code_hash`. No artifact bucket and no `update-function-code`. |
| Rollback | A pull request that undoes only the runtime change ([Roll back](#roll-back)). No published versions or aliases. |
| Execution role | `stage-certlab-api`, created in the console and adopted by Terraform with `import`. CI only reads and passes it. |
| Deletion | The CI role has no delete action. The [deletion guard](#deletion-guard) blocks a plan with `delete` before any apply, and `forget` on a push. |
| Logs | Log group `/aws/lambda/stage-certlab-api`, created by Terraform, 7-day retention. Lambda format `Text`; pino writes JSON to stdout. |
| Throttling and routes | Rate 5 requests/s, burst 10 on `$default`. No reserved concurrency. Only `GET /health`, no catch-all route. |
| Domain | `api.stage.certlab.app` on the HTTP API, DNS on Cloudflare, default `execute-api` endpoint disabled. |
| Alarms | Four CloudWatch error alarms with no actions ([Error alarms](#error-alarms)). No API Gateway access logs until phase 3. |
| Defaults and cost | 256 MB, 10 s timeout, payload 2.0, `$default` with `auto_deploy`. No NAT, ALB or VPC. Close to USD 0 per month plus the domain; a pull request that adds a paid resource states its monthly estimate ([ADR-0006](adr/0006-infrastructure-aws-terraform.md)). |

## Artifact, change detection and rollback

1. **Build.** After `pnpm install --frozen-lockfile` and before the AWS role is assumed, the workflow runs `pnpm --filter @certlab/api package:lambda`. It writes `apps/api/dist/lambda-package/index.mjs` (handler `index.handler`) and `lambda.zip`: one stored entry with a fixed timestamp and permissions, so the same commit gives the same hash. The zip is never committed or uploaded.
2. **Plan.** `lambda_package_path` (`infra/envs/stage/variables.tf`) points to the zip. `terraform validate` treats it as unknown, so `scripts/validate-terraform.sh` passes on a clean checkout with no `apps/api/dist`; a plan without the zip fails with a clear error.
3. **Detect.** A code change changes the hash, and the plan shows an in-place update of the function. No code change, no diff.
4. **One writer.** Terraform is the only writer of the function code, so the console and CI cannot drift on it.

## Execution role and bootstrap

The maintainer creates and changes the execution role in the console, because CI cannot write IAM. Terraform adopts it with the two `import` blocks in `infra/envs/stage/imports.tf` (the role, and the inline policy with import ID `stage-certlab-api:stage-certlab-api`).

**Order for every change of this role:** pull request reviewed → the maintainer applies the document in the console → merge. Without the console step, the push run plans an update of the inline policy and the [deletion guard](#deletion-guard) stops it before the apply.

Exact values, also in `infra/envs/stage/api.tf`. Paste the documents as they are, replacing only `<account-id>`:

- Name `stage-certlab-api`, path `/`, description `Execution role of the stage Certlab API Lambda function.`, maximum session 1 hour, no managed policy, no permissions boundary.
- The four [standard tags](stage-bootstrap.md#naming-and-tags) with `managed-by = terraform`, on the role only.
- Trust policy (no `Sid`):

  ```json
  {
    "Version": "2012-10-17",
    "Statement": [
      {
        "Effect": "Allow",
        "Principal": { "Service": "lambda.amazonaws.com" },
        "Action": "sts:AssumeRole"
      }
    ]
  }
  ```

- Inline policy `stage-certlab-api`. No `logs:CreateLogGroup`, so Lambda cannot create a group without retention. The parameters use the AWS managed key `aws/ssm`, so no KMS action is needed. The function never reads `/certlab/stage/database/migration-url`.

  ```json
  {
    "Version": "2012-10-17",
    "Statement": [
      {
        "Sid": "WriteFunctionLogs",
        "Effect": "Allow",
        "Action": ["logs:CreateLogStream", "logs:PutLogEvents"],
        "Resource": "arn:aws:logs:us-east-1:<account-id>:log-group:/aws/lambda/stage-certlab-api:*"
      },
      {
        "Sid": "ReadRuntimeDatabaseUrl",
        "Effect": "Allow",
        "Action": "ssm:GetParameter",
        "Resource": "arn:aws:ssm:us-east-1:<account-id>:parameter/certlab/stage/database/runtime-url"
      },
      {
        "Sid": "ReadAuthSecret",
        "Effect": "Allow",
        "Action": "ssm:GetParameter",
        "Resource": "arn:aws:ssm:us-east-1:<account-id>:parameter/certlab/stage/auth/secret"
      }
    ]
  }
  ```

CI gets read access to this role and `iam:PassRole` on its exact ARN, with `iam:PassedToService = lambda.amazonaws.com`. A widening of the CI role follows the same order, with the document rendered by the code ([Apply a policy change in the console](github-oidc-runbook.md#apply-a-policy-change-in-the-console-administrator)).

## Auth settings and secret (phase 1.4)

`infra/envs/stage/api.tf` passes the auth settings of [auth-contract.md](auth-contract.md#configuration-per-environment) as environment variables: `AUTH_ENABLED`, `AUTH_SECRET_VERSION`, `AUTH_BASE_URL`, `AUTH_TRUSTED_ORIGINS`, `AUTH_COOKIE_PREFIX`, `AUTH_SECURE_COOKIES`, and the names (never the values) of `AUTH_SECRET_PARAMETER` and `DATABASE_URL_PARAMETER`. The app settings are in [apps/api/README.md](../apps/api/README.md#settings).

- **`AUTH_ENABLED`** (default `false`). With `false`, the function reads no secret, opens no database connection, and `/auth/*` has no route and no CORS. Setting it back to `false` is the fast rollback of [auth-contract.md](auth-contract.md#roll-back).
- **With `true`**, the function reads `/certlab/stage/auth/secret` and `/certlab/stage/database/runtime-url` at cold start. A missing, empty or short (under 32 characters) secret, or a denied read, stops the cold start with one log line that names the setting, never a value, and the function then serves nothing, `GET /health` included. **Risk:** merge a pull request that sets `true` only after the secret exists and `ReadAuthSecret` is in the console.
- **`AUTH_SECRET_VERSION`** (default `1`) is not read by the code. Raising it replaces every execution environment, so the new ones read the current secret (rotation step 2 in [auth-contract.md](auth-contract.md#roll-back)).
- `infra/envs/stage/tests/auth-settings.tftest.hcl` checks the variables offline.

### Create the auth secret

The maintainer creates it once, before the pull request that sets `AUTH_ENABLED` to `true`: **Systems Manager → Parameter Store → Create parameter**, name `/certlab/stage/auth/secret`, tier Standard, type `SecureString`, KMS key `alias/aws/ssm`, the [standard tags](stage-bootstrap.md#naming-and-tags) with `managed-by = manual`, and at least 32 random characters from the password manager. Never type the value in a shell, a file or a ticket. To rotate: store a new value, then raise `AUTH_SECRET_VERSION`; record the date only.

## Deletion guard

`Plan guard` runs `terraform show -json tfplan` and `scripts/check-stage-plan.sh` before any apply, on a push and on every dispatch (with or without apply), so a plan-only run shows the same verdict.

- **Allowlist.** Each resource change must be exactly `["no-op"]`, `["create"]`, `["read"]`, `["update"]` or, on manual dispatch only, `["forget"]`. Anything with `"delete"` fails, so replacements and deposed objects fail too, in every module. An errored, incomplete or deferred plan fails.
- **Console-managed IAM.** A change other than `no-op` (or `forget` on dispatch) to `module.github_oidc`, `aws_iam_role.api_execution` or `aws_iam_role_policy.api_execution` fails in both modes: it means the console and the code differ.
- **Output.** It prints only addresses and actions, never values. The plan JSON stays in `RUNNER_TEMP` and is removed.
- **Tests.** `scripts/test-check-stage-plan.sh` runs in the `Terraform` CI job with real plans of a throwaway configuration.
- **Why.** The CI role has no delete action (except `s3:DeleteObject` on the state lock file), so a delete would fail midway. A change that needs one goes through [Delete and recreate a resource](#delete-and-recreate-a-resource); a `removed` block goes through [Forget a resource](#forget-a-resource).

## Logs, throttling and routes

- **Log group** `/aws/lambda/stage-certlab-api`, created before the function, 7-day retention, standard tags.
- **Log format** `Text`. Each pino line is one JSON object with the request ID.
- **Throttling** 5 requests/s and burst 10 on `$default`. No reserved concurrency.
- **Routes.** Only `GET /health`. Any other path gets the API Gateway 404 without invoking the Lambda. Evidence of a 404 in stage says which layer answered.

## Stage URL before and after the domain

- **Single source.** CI reads the URL from `terraform output -raw api_url` (`https://api.stage.certlab.app`), masks it with `add-mask`, and never writes it to the job summary.
- **API id out of the log.** Two layers keep the HTTP API id out of the public Actions log:
  1. Before `terraform init`, `scripts/mask-stage-api.sh` looks the API up by name and masks its id and default URL.
  2. `plan` and `apply` run through `scripts/run-redacted.sh`, which pipes both streams through `scripts/redact-terraform-output.sh`. The filter replaces the id with `***`, keeps Terraform's exit status and fails the step if it fails.
- **Safety net.** `Check the log redaction` (`scripts/check-terraform-log-redaction.sh`) runs after the apply, also after a failed one, and fails the job if the id or an `execute-api` host is in the log. Then open the run, choose **Delete all logs**, and open a follow-up issue for the filter.
- **Tests.** `scripts/test-redact-terraform-output.sh` and `scripts/test-mask-stage-api.sh` run in the `Terraform` CI job. Known limit: an id printed alone before anything identifies it, on the very first apply, cannot be recognized; the post-run check covers it.

## Domain sequence

All DNS of `certlab.app` stays on Cloudflare, with no Route 53 zone. The maintainer creates the records by hand, DNS only (not proxied), and CI needs no Cloudflare credentials.

### Domain pieces

To recreate a piece, follow this order from that piece on. Each AWS piece is its own pull request, merged only when the piece before it is in place.

| Piece | Who | What | Check |
|---|---|---|---|
| 1. Certificate | Pull request, then CI | `aws_acm_certificate.api`, DNS validation, not exportable, output `api_certificate_validation_records` | The next plan shows no change |
| 2. Validation record | Maintainer, Cloudflare | `CNAME` with the name and value of the output, kept while the certificate exists so ACM can renew it | `dig CNAME <name> +short` returns the value; ACM shows `ISSUED` |
| 3. Custom domain | Pull request, then CI | `aws_acm_certificate_validation.api` (waits up to 10 minutes), the regional domain with `TLS_1_2`, the root mapping to `$default`, sensitive output `api_domain_target` | Domain `AVAILABLE`, one mapping with an empty key, the next plan shows no change |
| 4. API record | Maintainer, Cloudflare | `CNAME` `api.stage` to the [custom domain target](#custom-domain-target) | `/health` answers 200 on the domain |
| 5. Default endpoint off | Pull request, then CI | `disable_execute_api_endpoint` on the HTTP API | The smoke test passes and the default endpoint answers 404 ([Read-only evidence](#read-only-evidence)) |

The first custom domain of an account needs the service-linked role `AWSServiceRoleForAPIGateway`, which CI cannot create. It exists in `certlab-stage`.

ACM renews the certificate while it is in use and the piece 2 record resolves. To replace it, see [Replace the certificate](#replace-the-certificate).

### Custom domain target

The `api.stage` CNAME points to `d-<id>.execute-api.us-east-1.amazonaws.com`. The output is sensitive, so read it in the console (**API Gateway → Custom domain names → `api.stage.certlab.app` → Configurations**) or with the read-only profile, in bash:

```sh
(
  set -euo pipefail
  unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_PROFILE
  tmp="$(mktemp -d)"
  trap 'rm -r "$tmp"' EXIT
  aws_read() {
    aws --profile certlab-stage-read --region us-east-1 --output json "$@" 2>"$tmp/error" ||
      { scripts/compare-iam-policy.sh --mask <"$tmp/error" >&2; return 1; }
  }
  aws_read apigatewayv2 get-domain-name --domain-name api.stage.certlab.app | jq '.DomainNameConfigurations[0]
    | {target: .ApiGatewayDomainName, status: .DomainNameStatus, certificateId: (.CertificateArn // "" | split("/") | last)}'
  aws_read apigatewayv2 get-api-mappings --domain-name api.stage.certlab.app | jq '[.Items[] | {key: .ApiMappingKey, stage: .Stage}]'
)
dig CNAME api.stage.certlab.app +short
curl -s -i https://api.stage.certlab.app/health 2>/dev/null
```

Expect `AVAILABLE`, one mapping with an empty key and `$default`, `dig` returning the target, and `HTTP/2 200` with `X-Request-ID` and `{"status":"ok"}`. Keep the target and the certificate ID in your terminal; issues and pull requests do not need them.

## Automatic deploy runbook

`Stage Terraform` (`.github/workflows/stage-terraform.yml`) deploys stage after every merge to `main`, one run at a time. The steps, in order:

1. `Record the revision` → `Build the Lambda zip` → `Assume the CI role` → `Mask the API id` → `Terraform init` → `Terraform plan` → `Plan guard`.
2. `Check that the revision is still the tip of main` (only on a run that applies).
3. `Migrate the stage database` ([Migrations](#migrations)), the first write of the run.
4. `Check again that the revision is still the tip of main`.
5. `Terraform apply` of the saved plan → `Check the log redaction` → `Smoke test`.

### Triggers

| Trigger | Plan and guard | Migrate, apply and smoke |
|---|---|---|
| Push to `main` (any merged pull request, docs-only included) | ✓ | ✓ |
| Manual dispatch from `main`, `apply` unchecked | ✓ | — |
| Manual dispatch from `main`, `apply` checked with the [reviewed plan digest](#reviewed-plan-digest) | ✓ | ✓ |
| Pull request, fork or any other branch | — | — |

- **Order of runs.** The concurrency group `stage-terraform` runs one at a time, never cancels a running one, and `queue: max` keeps every waiting run in order of waiting, not of the pushes.
- **Tip checks.** `scripts/check-stage-tip.sh` runs before the migration and again right before the apply. If `main` moved, a push run skips the rest with `Not migrated or applied: superseded by <commit>` or `Migrated, not applied: superseded by <commit>`; confirm that the newer commit's run deployed. A dispatch fails. An unreadable tip fails any run.
- **Re-runs** build and plan their own commit, so they apply only while it is the tip. To deploy again without a new commit, dispatch from `main`: first without apply, then with apply and the digest. A `[skip ci]` push starts no run. **Never re-run a run older than a merge that added resources** (such as the LAB-50 alarms): its plan proposes removing them. Dispatch instead.

### Reviewed plan digest

A manual apply applies only the plan the maintainer reviewed:

1. Dispatch without apply. `Plan guard` prints `Plan digest: <digest>` in the log and the job summary.
2. Review the plan and copy the digest.
3. Dispatch with apply and the digest in `plan_digest`. The guard fails before the apply when its plan has another digest or the input is empty. If `main` or stage moved, start again at step 1.

`scripts/stage-plan-digest.sh` computes an HMAC-SHA256 of the commit and every planned change, keyed by the `STAGE_PLAN_DIGEST_KEY` secret of the Environment `stage`, so the digest is safe to print. Without the secret, every dispatch fails at `Plan guard`. The maintainer creates or rotates it with a random value; older digests stop matching:

```sh
openssl rand -hex 32 | gh secret set STAGE_PLAN_DIGEST_KEY --env stage --repo jlucasgaspar/certlab-monorepo
```

### Migrations

`Migrate the stage database` applies the versioned SQL of `apps/api/migrations`, only after the first tip check passed on a run that applies. It is the only step that reads the migrator credential. The deploy order and the states after a partial run are in the [auth contract](auth-contract.md#order-of-a-deploy).

1. **Credential.** Reads `/certlab/stage/database/migration-url`, masks it and passes it only to `pnpm --filter @certlab/api db:migrate:stage`. The command refuses a URL without `sslmode=require` or `verify-full`, with extra options or hosts, or on the pooled host, and checks that the session is `certlab_migrator` before any write.
2. **Lock.** A session advisory lock serializes every migration; after 2 minutes the step fails with `Another migration holds the lock` and changes nothing.
3. **Journal guard.** Fails, with the database unchanged, when two entries of `apps/api/migrations/meta/_journal.json` share a `when`, an entry is older than the one before it, or an unapplied entry is not newer than the newest applied one (an applied entry whose SQL changed looks the same).
4. **Migrate.** Drizzle runs every pending migration and its journal row in one transaction; a failure rolls back the batch. A re-run is a no-op.
5. **Grants.** `apps/api/db/roles/grants.sql`, then `verify-grants.sql`; the step fails when either fails or a check is false ([Database roles](neon-stage-runbook.md#database-roles)).
6. **Report.** The log and the job summary get the applied tags and the `Schema revision`, then the `verify-grants.sql` result. An error prints only the phase and its SQLSTATE or client error code, never server text or the URL.

Tests: `apps/api/test/stage-migration.database.test.ts` (clean apply, re-run, failed batch, failed grant, journal guards, concurrency, lock timeout), `db-roles.database.test.ts` and `stage-migration.test.ts`, in the CI `Test` job.

#### Schema revision

The job summary of a run that migrated shows, for example:

```text
- Schema revision: `0000_auth_schema`, applied by this run: 0000_auth_schema
- verify-grants.sql: 54 checks, 0 failed
```

The schema of stage is the `Schema revision` line of the newest run that printed one. Before you report it, classify each later run that reached the step by its `Migration step failed:` line:

- **Settled:** the step printed a `Schema revision` line.
- **Unchanged:** no result line because the step failed before the command started, or a failure that leaves the schema as it was: `connection failed`, `role check failed`, `lock failed`, `journal read failed`, `The session role is not certlab_migrator`, a journal guard message, `Another migration holds the lock`, or `migration failed with SQLSTATE` outside class `08`, class `57` and `40003`.
- **Inconclusive:** anything else, because the batch may have committed: `migration failed with client error`, `journal read after migration failed`, `migration failed with SQLSTATE unknown` or class `08`, `57` or `40003`, or a step that stopped without a result line after the command started. A `Migration step: connection failed …` line alone is not a result line.

After an inconclusive run, the schema is unknown until the next authorized run prints a `Schema revision` line. Do not report an older line.

#### Migration failure and resume

| Failure | Meaning | What to do |
|---|---|---|
| Journal guard (`two migrations with the timestamp`, `out of order`, `is not applied and is not newer`) | Nothing changed. A migration has a timestamp the migrator would skip | [Fix a rejected timestamp](#fix-a-rejected-timestamp). Never edit `drizzle.__drizzle_migrations` |
| `The session role is not certlab_migrator` | The parameter holds another role's URL. Nothing changed | The maintainer stores the direct URL of `certlab_migrator` ([Neon runbook](neon-stage-runbook.md#maintainer-procedure), step 3), then re-run while the commit is the tip, or dispatch from `main` |
| `migration failed with SQLSTATE`, classified unchanged | The batch rolled back | Fix the migration in a new pull request |
| Inconclusive ([Schema revision](#schema-revision)) | The batch may have committed | Treat the schema as unknown. Re-run while the commit is the tip, or dispatch from `main`: the next step prints the `Schema revision` line |
| `grants.sql failed`, `verify-grants.sql failed` or a false check | Migrations committed; grants rolled back or a check is false | Fix the cause in a pull request; its run migrates nothing and runs both again |
| `Another migration holds the lock` | Another session is migrating. Nothing changed | Wait, then re-run or dispatch |
| Parameter read error, or `connection`, `role check`, `lock`, `journal read` failed | Could not reach the database before migrating. Nothing changed | Check the parameter metadata (read-only) and the Neon status, then re-run or dispatch |
| `Migrated, not applied: superseded` | Schema ahead of the live code, which still works because migrations are additive | The newer commit's run migrates (no-op) and applies. Without one, dispatch from `main` |
| `Terraform apply` or `Smoke test` failed after a migration | Schema ahead, or new schema and code live | See [Diagnosis](#diagnosis). Roll back the runtime code only; migrations stay on `main` |

Stage is migrated only by an authorized run. Applying SQL by hand does not replace it.

#### Fix a rejected timestamp

Change only an entry that never ran. `db:generate` does not fix it.

1. **List applied migrations** from the `applied by this run` tags of every authorized run and the `Migration evidence` in the issues. Agents never read the database or the migrator credential.
2. **Classify each named entry:**
   - **Applied** (listed): restore its SQL file, its `when` and, for `out of order`, its position from the `Revision` that applied it.
   - **Pending** (never listed, and every run since its merge accounted for, none of them inconclusive): move it.
   - **Uncertain** (for example a run since its merge was inconclusive, even when a later retry printed `applied by this run: none`): stop and change no timestamp. A retry that applies nothing settles the current schema but does not prove which tags the earlier batch applied, and no run can settle it while the guard rejects the journal. The maintainer compares the `when` and SQL hash pairs with [Classify an uncertain migration](#classify-an-uncertain-migration) before any entry moves: restore an applied pair, move only a proven pending entry, and stop on an undetermined one.
3. **Move only pending entries.** Move each pending entry, with every pending entry after it, to the end of `entries` in their original order. Give each a `when` newer than the newest applied migration and strictly increasing (for example `date +%s000`, then +1 ms each), and renumber `idx`. `when` stays a JSON integer. Leave applied entries untouched.
4. **Check** with `pnpm --filter @certlab/api db:check` and `pnpm test` with the database tests.
5. After the merge, the push run migrates the moved entry.

#### Migration evidence

The evidence is the authorized run. After a run that migrated, record in the issue only: the run link, its `Revision` and event, the `Schema revision` line with its `applied by this run` tags, and the `verify-grants.sql: <n> checks, 0 failed` line. Never the URL, host, endpoint ID, password or account ID.

If the run that applied a migration did not pass `verify-grants.sql`, record two runs: the first later run that passed `verify-grants.sql` with that migration in its schema, and the run whose `Migrations applied by this run` line lists the tag. When no run proves the application, keep that part of the check open. This evidence does not close the LAB-64 gate ([What blocks exposure](auth-contract.md#what-blocks-exposure)).

### Smoke test

`scripts/smoke-stage-api.sh` calls `GET /health` on the masked `api_url`. It passes only on status 200, a body equal to `{"status":"ok"}` and an `X-Request-ID` header. It tries 6 times, waiting 5, 10, 20, 30 and 30 seconds, and prints only the reason of each failure (`no response`, `status <code>`, `unexpected body`, `missing or invalid X-Request-ID`) and, on success, the request id. `scripts/test-smoke-stage-api.sh` tests it offline in the `Terraform` CI job.

### Confirm the result

A deploy worked when all of these hold:

1. The run of the merge (or the dispatch) is green, and its job summary shows the `Revision`, the event, that it applied, and `Smoke test: pass`.
2. If it migrated, the summary shows the `Schema revision` line and `verify-grants.sql: <n> checks, 0 failed`.
3. Optional, read-only: find the smoke request in the logs ([Correlate a call](#correlate-a-call-in-cloudwatch-logs)).

### Diagnosis

Open the failed run and read the first failed step. Before the migration nothing changed; from the migration on, the database may have; from the apply on, AWS may have.

| Failed step | Meaning | What to do |
|---|---|---|
| Build the Lambda zip | Code or lock file does not build | Fix it in a pull request |
| Assume the CI role | Trust, environment or secrets do not match | See [github-oidc-runbook.md](github-oidc-runbook.md) |
| Terraform init or plan | Backend access, provider error or a denied read | Read the redacted log. A stuck lock: [infra/README.md](../infra/README.md#recovery) |
| Plan guard | A blocked change; the step lists each address and action | `delete` or replace: [Delete and recreate a resource](#delete-and-recreate-a-resource). `forget` on a push: [Forget a resource](#forget-a-resource). Console-managed IAM: fix the console or the code. `differs from the reviewed plan` or a missing key: [Reviewed plan digest](#reviewed-plan-digest) |
| Tip check, warning `Not migrated or applied: superseded` | A newer commit is the tip. Nothing ran | Confirm the newer run deployed; without one, dispatch from `main` |
| Tip check failed | Unreadable tip, or a dispatch that is no longer the tip | Read the log. Dispatch again from `main`, first without apply |
| Migrate the stage database, or `Migrated, not applied: superseded` | Migration, guard, grants or check failed, or schema ahead of code | [Migration failure and resume](#migration-failure-and-resume) |
| Terraform apply | AWS denied a change or the apply stopped midway | Read the redacted log and check the lock. `AccessDenied` on a tag or retention: [limits](#failure-drift-and-rollback-limits). A `tainted` resource: delete and recreate it |
| Check the log redaction | The API id or an `execute-api` host is in the log | **Delete all logs** of the run and open a follow-up issue |
| Smoke test | Applied, but stage does not answer the contract | `no response` or `5xx`: read the function logs ([Correlate a call](#correlate-a-call-in-cloudwatch-logs)). `404`: check the route and stage. Body or header: a contract regression. Roll back if the previous revision answered |

### Roll back

1. Open a pull request on the current `main` that undoes only the runtime change of the bad merge: the Lambda code (`apps/api/src` and the `packages` it bundles) and its tests. Undo the change, not the whole file. **Keep on `main`:** `apps/api/migrations` and what its checks use (`apps/api/src/auth/schema.ts`, `apps/api/db/roles`, the migration step in `apps/api/src/db`, the migration tests), and `.github/workflows`, `scripts` and `infra`. If undoing needs a change in one of those, fix forward instead.
2. Read the whole diff before opening it. `pnpm --filter @certlab/api db:check` and `pnpm test` with the database tests must pass.
3. After the merge, the push run applies an in-place update of the function. The smoke test must pass, and the job summary shows the live revision.

This works only for in-place changes. A rollback that would replace a resource follows [Delete and recreate a resource](#delete-and-recreate-a-resource).

### Delete and recreate a resource

For a change that forces a replacement, a `tainted` resource or the revert of such a change. The maintainer deletes; agents never change AWS.

1. The merge's run fails at `Plan guard`; nothing is applied. Read the blocked addresses.
2. Hold merges and dispatches until step 5 ends. Wait until no `Stage Terraform` run is pending, queued, waiting or in progress. This reads every page and prints each run that is not completed; continue only when it succeeds and prints nothing:

   ```sh
   gh api --method GET --paginate \
     'repos/jlucasgaspar/certlab-monorepo/actions/workflows/stage-terraform.yml/runs?per_page=100' \
     --jq '.workflow_runs[] | select(.status != "completed") | "\(.id) \(.status)"'
   ```

3. With `certlab-stage-read-write`, delete in the console each blocked resource and each dependent that the plan replaces with it (for example the `aws_lambda_permission` whose `source_arn` contains the API `execution_arn`). The federation and the execution role follow their own procedures, never this one. Stage may stop answering until step 5.
4. Dispatch with `apply` unchecked. The plan creates the deleted resources, shows `0 to destroy`, and the guard passes. Copy the digest.
5. Dispatch with `apply` checked and that digest. The smoke test must pass (after a recreated custom domain, update the piece 4 CNAME first).

### Forget a resource

`forget` drops a resource from the state and leaves it in AWS (a `removed` block with `destroy = false`). Only on manual dispatch, with the plan reviewed:

1. A reviewed pull request adds the `removed` block ([rollback and removal](github-oidc-runbook.md#rollback-and-removal)). A `removed` block cannot name a `for_each` instance key: for one instance, see [Forget one alarm](#forget-one-alarm).
2. The push run fails at `Plan guard` with `forget is allowed only on manual dispatch`, as expected. Hold other merges until step 4 ends, and wait until no run is pending (the command of [Delete and recreate a resource](#delete-and-recreate-a-resource), step 2).
3. Dispatch without apply. Review: only the expected `forget`, `0 to destroy`. Copy the digest.
4. Dispatch with apply and that digest.

### Correlate a call in CloudWatch Logs

The smoke test prints the `X-Request-ID`; the app logs it as `requestId`. In bash, read-only:

```sh
export AWS_PROFILE=certlab-stage-read AWS_REGION=us-east-1
REQUEST_ID='<request id printed by the smoke test>'
aws logs filter-log-events --log-group-name /aws/lambda/stage-certlab-api \
  --start-time "$(( ($(date +%s) - 3600) * 1000 ))" \
  --filter-pattern "\"${REQUEST_ID}\"" \
  --query 'events[].message' --output text |
  jq -c '{requestId, method, route, status}'
```

Expect one line with the same `requestId`, `GET`, `/health` and `200`. Record only that line and the date.

## Failure, drift and rollback limits

- **Failure midway through an apply.** A created but unfinished resource is `tainted`; the next plan replaces it, the guard blocks it, and the maintainer deletes it (and its dependents) in the console. See [Delete and recreate a resource](#delete-and-recreate-a-resource).
- **No emergency shutdown.** A code rollback leaves the public endpoint, the invoke permission and the CI policy in place. To stop the API, the maintainer disables the workflow, waits for every running and pending run, then deletes the resources in the console, forgets them with a reviewed `removed` block and restores the previous CI policy.
- **Removing a tag from an API Gateway resource, or the log group retention,** is an in-place update that fails with `AccessDenied`: the CI role has no `apigateway:DELETE` or `logs:DeleteRetentionPolicy`, and the guard does not catch it. The maintainer removes it in the console right before the merge that removes it from the code, and no other merge enters in between.
- **Drift.** A plan that updates the federation or the execution role means the console and the code differ. Do not apply it; fix one side and plan again. The guard fails it.
- **Redaction filter or lock.** A Terraform step whose log ends abruptly, or a run that died, can leave the native lock file: follow [infra/README.md](../infra/README.md#recovery), then read the log.

## Read-only evidence

Run with the read-only profile in a private shell, without `set -x`. Paste only sanitized output: never the account ID, the API ID or the `execute-api` URL.

```sh
export AWS_PROFILE=certlab-stage-read AWS_REGION=us-east-1
API_ID="$(aws apigatewayv2 get-apis --query "Items[?Name=='stage-certlab-api'].ApiId | [0]" --output text)"
EXEC_URL="$(aws apigatewayv2 get-api --api-id "$API_ID" --query ApiEndpoint --output text)"
```

**Default endpoint disabled.** Passes only when `DisableExecuteApiEndpoint` is `True` and the default endpoint answers `404` (a disabled HTTP API endpoint answers 404, per [AWS re:Post](https://repost.aws/knowledge-center/api-gateway-disable-endpoint)). It prints neither the URL nor the id:

```sh
(
  disabled="$(aws apigatewayv2 get-api --api-id "$API_ID" --query DisableExecuteApiEndpoint --output text)"
  [ "$disabled" = True ] || { echo "DisableExecuteApiEndpoint is ${disabled:-empty}, expected True"; exit 1; }
  case "$EXEC_URL" in
    https://*.execute-api.us-east-1.amazonaws.com) ;;
    *) echo 'EXEC_URL is not an execute-api HTTPS URL'; exit 1 ;;
  esac
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$EXEC_URL/health" 2>/dev/null)" ||
    { echo "default endpoint /health: transport error (${code:-no code})"; exit 1; }
  [ "$code" = 404 ] || { echo "default endpoint /health: $code, expected 404"; exit 1; }
  echo 'default endpoint /health: 404, disabled'
)
```

**Routes, function, role.** Expect only `GET /health`, one `AWS_PROXY` integration with payload `2.0`, `AutoDeploy` true, rate 5, burst 10; `nodejs26.x`, `arm64`, 256, 10, `Text`, no reserved concurrency (`{}`); an invoke policy with one statement for `apigateway.amazonaws.com` whose `SourceArn` ends in `/*/GET/health`; the trust to `lambda.amazonaws.com`, the four tags and retention 7. The `sed` filters replace the account ID and the API ID:

```sh
aws apigatewayv2 get-routes --api-id "$API_ID" --query 'Items[].RouteKey'
aws apigatewayv2 get-integrations --api-id "$API_ID" --query 'Items[].{type:IntegrationType,payload:PayloadFormatVersion}'
aws apigatewayv2 get-stage --api-id "$API_ID" --stage-name '$default' \
  --query '{autoDeploy:AutoDeploy,rate:DefaultRouteSettings.ThrottlingRateLimit,burst:DefaultRouteSettings.ThrottlingBurstLimit}'
aws lambda get-function-configuration --function-name stage-certlab-api \
  --query '{runtime:Runtime,arch:Architectures,memory:MemorySize,timeout:Timeout,logFormat:LoggingConfig.LogFormat,logGroup:LoggingConfig.LogGroup}'
aws lambda get-function-concurrency --function-name stage-certlab-api
aws lambda get-policy --function-name stage-certlab-api --query Policy --output text \
  | sed -E 's/[0-9]{12}/<account-id>/g; s/execute-api:([a-z0-9-]+):<account-id>:[a-z0-9]+/execute-api:\1:<account-id>:<api-id>/g'
aws iam get-role --role-name stage-certlab-api \
  --query 'Role.{path:Path,description:Description,session:MaxSessionDuration,trust:AssumeRolePolicyDocument,tags:Tags}'
aws iam get-role-policy --role-name stage-certlab-api --policy-name stage-certlab-api --query PolicyDocument \
  | sed -E 's/[0-9]{12}/<account-id>/g'
aws logs describe-log-groups --log-group-name-prefix /aws/lambda/stage-certlab-api \
  --query 'logGroups[].{name:logGroupName,retentionDays:retentionInDays}'
```

Use `curl -s` and drop curl's errors: `curl -S` prints the URL in its error messages.

## HTTP contract

- `GET /health` is the liveness check, outside the `/v1` routes of [design.md §4.4](design.md#44-api-style). Stage exposes only this route.
- Application errors use `{ error: { code, message, details? } }`. `code` is stable; `message` follows `Accept-Language` (`en` or `pt-BR`, fallback `en`), stated in `Content-Language`. Clients branch on `code`.
- Local evidence: `apps/api/test/app.test.ts`, `openapi.test.ts`, `lambda.test.ts` and `request-logging.test.ts`.

## Error alarms

Four CloudWatch alarms of the stage API (LAB-50), to inspect in the console during tests and investigations. They have **no actions** (no notifications in the MVP) and do not decide whether a rollout is validated: the tests and the smoke do ([auth-contract.md](auth-contract.md#what-blocks-exposure)).

Code: `infra/envs/stage/alarms.tf`. CI permissions: [github-oidc-runbook.md](github-oidc-runbook.md#phase-14-alarm-permissions). Offline checks: `infra/envs/stage/tests/alarms.tftest.hcl` and `scripts/test-stage-ci-policy.sh`.

### Signals and thresholds

Each alarm evaluates one 5-minute period with one datapoint; missing data is not breaching.

| Alarm | Metric | Threshold | What it catches |
|---|---|---|---|
| `stage-certlab-api-lambda-errors` | `AWS/Lambda` `Errors` | Sum ≥ 1 | Failed invocations: timeout, runtime crash, unhandled rejection. A handled `500` does not count |
| `stage-certlab-api-http-5xx` | `AWS/ApiGateway` `5xx`, `$default` | Sum ≥ 1 | The application `500` and API Gateway 5xx on integration failure. A quiet alarm does not prove no 5xx |
| `stage-certlab-api-lambda-duration` | `AWS/Lambda` `Duration` | Maximum ≥ 8000 ms | The slowest call reached 80% of the timeout |
| `stage-certlab-api-lambda-throttles` | `AWS/Lambda` `Throttles` | Sum ≥ 1 | The account concurrency limit. The API Gateway `429` is not counted |

One failure can trigger several alarms. Read them together, then correlate with the logs and the `REPORT` lines. Cost: USD 0.40 per month, inside the free tier of 10 alarms.

### Alarm checks

Read-only. Record only these values and the date:

```sh
export AWS_PROFILE=certlab-stage-read AWS_REGION=us-east-1
aws cloudwatch describe-alarms --alarm-name-prefix stage-certlab-api- \
  --query 'MetricAlarms[].{name: AlarmName, state: StateValue, namespace: Namespace, metric: MetricName,
    statistic: Statistic, threshold: Threshold, period: Period, missing: TreatMissingData,
    actions: length(AlarmActions), ok: length(OKActions), insufficient: length(InsufficientDataActions)}' \
  --output json
```

Expect the four alarms of the table with `actions`, `ok` and `insufficient` equal to 0.

### Change or remove

- **Change a threshold or period:** a pull request that edits `alarms.tf` and the fixed values that `alarms.tftest.hcl` asserts.
- **Add an action:** not possible for the CI role; it needs its own decision and a CI policy change.
- **Remove an alarm:** the CI role has no `cloudwatch:DeleteAlarms`, so first [forget](#forget-a-resource) it, then the maintainer may delete it in the console. Keep the CI policy while any alarm remains. See [Forget one alarm](#forget-one-alarm) and [Stop managing all four alarms](#stop-managing-all-four-alarms).

## Rules preserved from the existing pipeline

- **Pull requests** run only the checks in [ci.md](ci.md), with no AWS credentials and no `environment: stage`.
- **Mutual exclusion.** Every workflow that writes the stage state uses the concurrency group `stage-terraform` ([Triggers](#triggers)); the native S3 lock is the second barrier.
- **Plan retention.** The plan file stays on the runner, never uploaded.
- **Identity.** Only a job with `environment: stage` on `main` assumes the role, and the role cannot change its own trust or permissions.
- Importing other manual resources and widening the CI role follow their own issue, with the plan reviewed first.

## Appendix: rare recovery procedures

Procedures that the MVP is not expected to need, kept here so a checkout can still run them. Only the maintainer runs the console steps; agents run only the read-only checks. **Stop at any check that fails** and do not continue to the next step.

### Validation record check

Use it while a certificate is being created or replaced. It reports only the certificate created since the attempt started.

1. Right before the action that creates the certificate (the console request, or the dispatch whose apply creates it), run `export ATTEMPT_STARTED="$(date -u +%s)"` in the shell where you will run the block.
2. Run the block from the repository root, in bash, with the read-only profile.
3. **Pass:** exactly one certificate created since `ATTEMPT_STARTED`, `ISSUED`, and its record resolves to the ACM value. **Stop:** `FAILED` or `VALIDATION_TIMED_OUT` never become `ISSUED`; start a new attempt. Otherwise run it again in a minute.

The printed `name` and `value` are the piece 2 record (public once in DNS). The ARN stays in a variable and AWS errors are masked; keep the certificate IDs in your terminal.

```sh
(
  set -euo pipefail
  unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_PROFILE
  [[ "${ATTEMPT_STARTED:-}" =~ ^[0-9]+$ ]] ||
    { echo 'Run export ATTEMPT_STARTED="$(date -u +%s)" right before the attempt starts.' >&2; exit 1; }
  tmp="$(mktemp -d)"
  trap 'rm -r "$tmp"' EXIT
  aws_read() {
    aws --profile certlab-stage-read --region us-east-1 --output json "$@" 2>"$tmp/error" ||
      { scripts/compare-iam-policy.sh --mask <"$tmp/error" >&2; return 1; }
  }
  # Every status and key type, so no certificate for the name is left out of the list.
  certificates="$(aws_read acm list-certificates \
    --certificate-statuses PENDING_VALIDATION ISSUED INACTIVE EXPIRED VALIDATION_TIMED_OUT REVOKED FAILED \
    --includes keyTypes=RSA_2048,RSA_3072,RSA_4096,EC_prime256v1,EC_secp384r1,EC_secp521r1 |
    jq --argjson since "$ATTEMPT_STARTED" '
      # CreatedAt is ISO 8601 with an offset, or epoch seconds with cli_timestamp_format = wire.
      # Anything else stops the block instead of hiding the certificate.
      def epoch: if type == "number" then floor else
        [capture("^(?<t>[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})([.][0-9]+)?(?<z>Z|[+-][0-9]{2}:?[0-9]{2})$")]
        | if length == 1 then .[0] else error("unreadable CreatedAt") end
        | (.t + "Z" | fromdateiso8601) - (if .z == "Z" then 0 else
            (if .z[0:1] == "-" then -1 else 1 end) * ((.z[1:3] | tonumber) * 3600 + (.z[-2:] | tonumber) * 60) end)
        end;
      [.CertificateSummaryList[] | select(.DomainName == "api.stage.certlab.app")
        | {arn: .CertificateArn, id: (.CertificateArn | split("/") | last), created: .CreatedAt,
           at: (.CreatedAt | epoch), status: .Status, inUse: .InUse}
        | .attempt = (.at >= $since)]
      | sort_by(.at)')"
  jq -r '.[] | [.id, (.created | tostring), .status, (if .inUse == true then "in use" elif .inUse == false then "not in use" else "unknown" end),
    (if .attempt then "this attempt" else "earlier" end)] | @tsv' <<<"$certificates"
  count="$(jq '[.[] | select(.attempt)] | length' <<<"$certificates")"
  [[ "$count" -gt 0 ]] || { echo 'No certificate created since the attempt started yet; run again in a minute.' >&2; exit 1; }
  [[ "$count" -eq 1 ]] ||
    { echo "$count certificates were created since the attempt started; tell them apart by ID in the console first." >&2; exit 1; }
  cert_arn="$(jq -r '.[] | select(.attempt) | .arn' <<<"$certificates")"
  certificate="$(aws_read acm describe-certificate --certificate-arn "$cert_arn" | jq -c '.Certificate | {
    status: .Status, renewal: .RenewalEligibility,
    inUse: (.InUseBy | if type == "array" then length > 0 else null end),
    name: .DomainValidationOptions[0].ResourceRecord.Name,
    value: .DomainValidationOptions[0].ResourceRecord.Value}')"
  [[ -n "$certificate" ]] || { echo 'Could not read the certificate of this attempt.' >&2; exit 1; }
  jq . <<<"$certificate"
  IFS=$'\t' read -r status name value < <(jq -r '[.status, .name // "", .value // ""] | @tsv' <<<"$certificate")
  case "$status" in
    ISSUED | PENDING_VALIDATION) ;;
    *) echo "The certificate of this attempt is $status and will not become ISSUED; start a new attempt." >&2; exit 1 ;;
  esac
  [[ -n "$name" ]] || { echo 'ACM has not published the validation record yet; run again in a minute.' >&2; exit 1; }
  if [[ "$(dig CNAME "$name" +short)" != "$value" ]]; then
    echo "The certificate of this attempt is $status, and its validation record does not resolve to the ACM value yet." >&2
    exit 1
  fi
  if [[ "$status" != ISSUED ]]; then
    echo 'The validation record resolves; the certificate of this attempt is still PENDING_VALIDATION. Run again in a minute.' >&2
    exit 1
  fi
  echo 'The certificate of this attempt is ISSUED, and its validation record resolves to the ACM value.'
)
```

### Check a certificate before deleting it

Run it with the exact certificate ID in `CERT_ID`, from the repository root, in bash. It passes only when the certificate is for `api.stage.certlab.app` and ACM returns an explicit, empty association list. Delete only an ID that this check has just passed, and match that ID in **ACM → List certificates** before you choose **Delete**.

```sh
(
  set -euo pipefail
  unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_PROFILE
  [[ "${CERT_ID:-}" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] ||
    { echo 'Set CERT_ID to the full certificate ID you noted.' >&2; exit 1; }
  tmp="$(mktemp -d)"
  trap 'rm -r "$tmp"' EXIT
  aws_read() {
    aws --profile certlab-stage-read --region us-east-1 --output json "$@" 2>"$tmp/error" ||
      { scripts/compare-iam-policy.sh --mask <"$tmp/error" >&2; return 1; }
  }
  account="$(aws_read sts get-caller-identity | jq -r '.Account')"
  certificate="$(aws_read acm describe-certificate --certificate-arn "arn:aws:acm:us-east-1:${account}:certificate/${CERT_ID}" |
    jq -c --arg id "$CERT_ID" '.Certificate | {id: $id, domain: .DomainName, status: .Status,
      uses: (.InUseBy | if type == "array" then length else null end)}
      | .verdict = (if .domain != "api.stage.certlab.app" then "other-domain"
          elif .uses == null then "unknown" elif .uses == 0 then "free" else "in-use" end)')"
  jq . <<<"$certificate"
  case "$(jq -r '.verdict // empty' <<<"$certificate")" in
    free) echo "ACM reports no association for $CERT_ID. Delete exactly this ID." ;;
    other-domain) echo "Certificate $CERT_ID is not for api.stage.certlab.app; do not delete it." >&2; exit 1 ;;
    unknown) echo "ACM did not return the associations of $CERT_ID; do not delete it." >&2; exit 1 ;;
    in-use) echo "Certificate $CERT_ID is still in use; do not delete it." >&2; exit 1 ;;
    *) echo "Could not read certificate $CERT_ID; do not delete it." >&2; exit 1 ;;
  esac
)
```

### Replace the certificate

ACM rejects deleting a certificate that the custom domain uses, and the [deletion guard](#deletion-guard) blocks a plan that replaces `aws_acm_certificate.api`. Never add a `removed` block for the certificate or its waiter: both stay declared in `infra/envs/stage/domain.tf`. Console steps run as `admin` with `certlab-stage-read-write`, in `us-east-1`.

With the pinned AWS provider (6.74; recheck after an upgrade), once the original certificate is deleted, the next plan creates the certificate and its waiter again with `0 to destroy`, and the guard lets it through.

1. **Hold the runs:** step 2 of [Delete and recreate a resource](#delete-and-recreate-a-resource).
2. **Note the original ID:** run the [Custom domain target](#custom-domain-target) block and note `certificateId`.
3. **Free the original certificate**, with one of the two sequences:
   - **Swap first (preferred, stage keeps answering).** `export ATTEMPT_STARTED="$(date -u +%s)"`, then **ACM → Request** a public certificate for `api.stage.certlab.app` with DNS validation (temporary, outside Terraform). Run the [validation record check](#validation-record-check) until it passes, adding its record in Cloudflare if it differs and keeping the existing one. Note its ID. In **API Gateway → Custom domain names → `api.stage.certlab.app` → Configurations → Edit**, choose that temporary certificate and save; the Custom domain target block must now show its ID.
   - **Domain recreated (stage stops answering until step 6).** Delete the API mapping, then the custom domain `api.stage.certlab.app`.
4. **Delete the original certificate:** run the [pre-delete check](#check-a-certificate-before-deleting-it) with the original ID until it passes (ACM can take minutes to drop the association), then delete exactly that ID.
5. **Plan and apply:** steps 4 and 5 of [Delete and recreate a resource](#delete-and-recreate-a-resource). The reviewed plan creates the certificate and the waiter (and, after a recreated domain, the domain and the mapping), with `0 to destroy`. Only when the plan creates `aws_acm_certificate.api`, run `export ATTEMPT_STARTED="$(date -u +%s)"` right before the dispatch with apply. Run the validation record check while it waits for `ISSUED`; fix the Cloudflare record if it changed. **Stop** if the guard blocks the plan: if the log says `aws_acm_certificate.api is tainted, so must be replaced`, the certificate of this attempt failed; check and delete exactly its ID, then plan again. Otherwise the original still exists; finish step 4.
6. **Finish:**
   - Swap first: the Custom domain target block must show the Terraform certificate. Run the pre-delete check on the temporary ID until it passes, delete it, and remove from Cloudflare any validation record no certificate uses.
   - Domain recreated: the first smoke test fails, as expected, while the piece 4 CNAME points to the deleted domain; confirm that `Terraform apply` succeeded. Update the CNAME to the new target, wait until `dig CNAME api.stage.certlab.app +short @1.1.1.1` and `@8.8.8.8` return it, then dispatch without and with apply again: the plan shows no change and the smoke test passes.
7. **Check:** pieces 2 to 4 of the [table](#domain-pieces) pass, and the next plan shows no change.

**If an apply times out waiting for `ISSUED`,** the certificate of this attempt exists but the waiter is not in the state. Do not create another certificate and do not reset `ATTEMPT_STARTED`:

1. Keep the same `ATTEMPT_STARTED` and note the certificate ID that the validation record check reports for this attempt.
2. Fix the record in Cloudflare and rerun the check until it passes (`ISSUED`).
3. Dispatch without apply. The new plan, with `0 to destroy`, creates only the waiter and updates the domain in place (swap first), or creates the waiter, the domain and the mapping (domain recreated). **Stop** if it creates a certificate.
4. Dispatch with apply and the new digest, then continue at step 6.

### Classify an uncertain migration

Use it in step 2 of [Fix a rejected timestamp](#fix-a-rejected-timestamp) when an entry is uncertain. Change no timestamp until it ends.

1. The maintainer reads the applied journal, read-only, with the owner credential from the password manager in `psql` as in the [Neon runbook](neon-stage-runbook.md#maintainer-procedure): `SELECT created_at, hash FROM drizzle.__drizzle_migrations ORDER BY created_at;`.
2. List the candidate revisions: the checkout and the `Revision` of every authorized run that reached the migration step since the entry first reached `main`. For each entry that the error names, take its pair at each candidate revision, both from that same revision: the `when` of its tag in `git show <revision>:apps/api/migrations/meta/_journal.json`, and the hash `git show <revision>:apps/api/migrations/<tag>.sql | shasum -a 256`.
3. **Applied:** a row equals a pair of the entry, timestamp and hash together, and no other tag has that same pair at any candidate revision. That version ran: restore the SQL file and the `when` of that revision, so the original pair is back, and do not move the entry.
4. **Pending:** no row equals any pair of the entry at any candidate revision, no row has the hash of any of its versions under any timestamp, and every timestamp that the entry has at a candidate revision is either free of rows or held by a row that is proven to belong to another migration: its pair equals the pair of exactly one other tag at a candidate revision. Only then has it never run.
5. **Undetermined:** anything else, for example a row whose pair belongs to more than one tag, a row with the hash of one of its versions under another timestamp, or a row at one of its candidate timestamps whose origin is not proven (an applied migration whose tag was replaced and whose SQL changed, even only by a comment, leaves such a row). Keep the entry undetermined, leave every timestamp intact and do not open the fix. Record only the tags and the result of each comparison.

Only an entry classified **Pending** moves (step 3 of [Fix a rejected timestamp](#fix-a-rejected-timestamp)); an **Applied** one is restored; an **Undetermined** one stops the fix.

### Forget one alarm

The four alarms are instances of one `for_each` resource, and a `removed` block cannot name an instance key (Terraform fails with `Resource instance keys not allowed`). So one reviewed pull request moves that instance to a resource of its own and forgets that resource. Example for `lambda-duration`:

1. Delete the `lambda-duration` key from `local.api_alarms` in `infra/envs/stage/alarms.tf`, and add:

```hcl
moved {
  from = aws_cloudwatch_metric_alarm.api["lambda-duration"]
  to   = aws_cloudwatch_metric_alarm.forgotten_lambda_duration
}

removed {
  from = aws_cloudwatch_metric_alarm.forgotten_lambda_duration

  lifecycle {
    destroy = false
  }
}
```

2. In the same change, drop each assert in `infra/envs/stage/tests/alarms.tftest.hcl` that names the forgotten key (for `lambda-duration`, `threshold == 8000`), and keep the asserts over `values(aws_cloudwatch_metric_alarm.api)`. Otherwise `terraform test` fails with `Invalid index`.
3. Follow steps 2 to 4 of [Forget a resource](#forget-a-resource), with the wait of step 2 of [Delete and recreate a resource](#delete-and-recreate-a-resource). **Stop** unless the reviewed plan shows `aws_cloudwatch_metric_alarm.forgotten_lambda_duration` as `forget`, moved from `aws_cloudwatch_metric_alarm.api["lambda-duration"]`, the other three alarms with no change, and `0 to destroy`.
4. To delete it from AWS too, the maintainer deletes the unmanaged alarm in the console after that apply. A later pull request may drop the two blocks once every state that held the alarm has applied them.

### Stop managing all four alarms

1. Forget or delete all four first (as above, one pull request).
2. In a reviewed pull request based on the current `main`, remove only the `ReadApiAlarms`, `WriteApiAlarms` and `TagApiAlarms` statements. In the same change, set the expected statements in `scripts/test-stage-ci-policy.sh` to `{}` and keep its other checks.
3. Apply it in the order console, then merge ([Apply a policy change in the console](github-oidc-runbook.md#apply-a-policy-change-in-the-console-administrator)). Never restore an older policy document: it would drop permissions added since.
