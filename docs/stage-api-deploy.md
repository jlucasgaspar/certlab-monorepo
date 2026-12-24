# Stage API deploy runbook

Every merge to `main` deploys the stage API through `Stage Terraform`. This page is the contract of that deploy; the step-by-step procedures are in `commands/`.

| I need to… | Go to |
| --- | --- |
| Know what a merge deploys, and in which order | [Automatic deploy runbook](#automatic-deploy-runbook) |
| Confirm a deploy or collect read-only evidence | [commands/stage-check.md](../commands/stage-check.md) |
| Understand a failed run or a failed migration | [commands/stage-diagnose.md](../commands/stage-diagnose.md) |
| Roll back, get past the deletion guard, or forget a resource or an alarm | [commands/stage-recover-resource.md](../commands/stage-recover-resource.md) |
| Fix a rejected migration timestamp | [commands/stage-migration-recovery.md](../commands/stage-migration-recovery.md) |
| Replace the certificate | [commands/stage-certificate.md](../commands/stage-certificate.md) |
| Change the execution role, the auth secret, or a tag CI cannot remove | [commands/stage-console-change.md](../commands/stage-console-change.md) |

**Code:** `infra/envs/stage`, `apps/api/scripts/package-lambda.mjs`, `.github/workflows/stage-terraform.yml` and `scripts/`. **Decisions:** [ADR-0003](adr/0003-backend-typescript-hono.md) and [ADR-0006](adr/0006-infrastructure-aws-terraform.md). **Related:** the CI identity in [github-oidc-runbook.md](github-oidc-runbook.md), the pull request checks in [ci.md](ci.md), naming and tags in [stage-bootstrap.md](stage-bootstrap.md#naming-and-tags).

## Access and risks

- **Maintainer:** every console change in AWS and Cloudflare, approvals and merges, as `admin` with `certlab-stage-read-write` on `certlab-stage`.
- **Agents:** read-only, with the `certlab-stage-read` profile ([maintainer-local-setup.md](maintainer-local-setup.md#aws-cli-profile)). Agents never change AWS.
- **Every merge to `main` applies at once.** A change that needs a console step goes to the console right before its merge.
- **The repository is public.** Use placeholders such as `<account-id>`. The account ID, the HTTP API id, `execute-api` host names and the state bucket name stay out of logs, issues and evidence. The domain `certlab.app` is public.

## Summary of decisions

| Topic | Decision |
| --- | --- |
| Runtime | Lambda `nodejs26.x`, `arm64`, 256 MB, 10 s timeout, payload 2.0; esbuild target `node26`. If the pinned provider rejects a runtime, update the provider and its lock file, not the runtime |
| Domain | `api.stage.certlab.app` on the HTTP API, DNS on Cloudflare, default `execute-api` endpoint disabled |
| Observability | Four error alarms with no actions. No API Gateway access logs until phase 3 |
| Cost | No NAT, ALB or VPC; close to USD 0 per month plus the domain. A pull request that adds a paid resource states its monthly estimate |

## Artifact, change detection and rollback

- **Build.** After `pnpm install --frozen-lockfile` and before the AWS role is assumed, the run executes `pnpm --filter @certlab/api package:lambda`. It writes `apps/api/dist/lambda-package/index.mjs` (handler `index.handler`) and `lambda.zip`, a deterministic zip: the same commit gives the same hash. Never committed or uploaded; no artifact bucket and no `update-function-code`.
- **Plan.** `lambda_package_path` points to the zip, used with `filename` and `source_code_hash`. `scripts/validate-terraform.sh` passes on a clean checkout without it; a plan without the zip fails clearly.
- **Detect.** A code change changes the hash, so the plan shows an in-place update of the function. Terraform is the only writer of the code.
- **Rollback.** A pull request that undoes only the runtime change ([Roll back](#roll-back)). No published versions or aliases.

## Execution role and bootstrap

The role `stage-certlab-api` is created and changed by the maintainer in the console, because CI cannot write IAM. Terraform adopts it with the two `import` blocks in `infra/envs/stage/imports.tf`. CI only reads it and has `iam:PassRole` on its exact ARN, with `iam:PassedToService = lambda.amazonaws.com`.

**Order for every change of this role:** pull request reviewed → the maintainer applies it in the console → merge. Exact values and documents: [Change the execution role](../commands/stage-console-change.md#change-the-execution-role).

## Auth settings and secret (phase 1.4)

`infra/envs/stage/api.tf` passes the settings of [auth-contract.md](auth-contract.md#configuration-per-environment) as environment variables: `AUTH_ENABLED`, `AUTH_SECRET_VERSION`, `AUTH_BASE_URL`, `AUTH_TRUSTED_ORIGINS`, `AUTH_COOKIE_PREFIX`, `AUTH_SECURE_COOKIES`, `AUTH_REQUIRE_INVITE` (`false`, open sign-up), the sender `EMAIL_FROM` ([stage auth email](../commands/stage-auth-email.md)), and the names (never the values) of `AUTH_SECRET_PARAMETER`, `DATABASE_URL_PARAMETER`, `GOOGLE_CLIENT_ID_PARAMETER`, `GOOGLE_CLIENT_SECRET_PARAMETER`, `GITHUB_CLIENT_ID_PARAMETER`, `GITHUB_CLIENT_SECRET_PARAMETER` and `RESEND_API_KEY_PARAMETER` ([api.md](api.md#settings)).

- **`AUTH_ENABLED`** (default `true` since LAB-64). With `false`: no secret read, no database connection, and no `/auth/*` route or CORS. Setting it back to `false` is the fast rollback ([auth-contract.md](auth-contract.md#roll-back)).
- **With `true`**, the function reads `/certlab/stage/auth/secret`, `/certlab/stage/database/runtime-url` and the [OAuth credentials](../commands/stage-oauth-apps.md) at cold start. A missing, empty or short (under 32 characters) secret, or a denied read, stops the cold start with one log line that names the setting, never a value; the function then serves nothing, `GET /health` included. **Merge `true` only after** the [auth secret](../commands/stage-console-change.md#create-the-auth-secret) and the [OAuth credentials](../commands/stage-oauth-apps.md) exist and `ReadAuthSecret` and `ReadOAuthCredentials` are in the console.
- **`AUTH_SECRET_VERSION`** (default `1`) is not read by the code. Raising it replaces every execution environment, so the new ones read the current secret.
- Offline check: `infra/envs/stage/tests/auth-settings.tftest.hcl`.

## Deletion guard

`Plan guard` runs `terraform show -json tfplan` and `scripts/check-stage-plan.sh` before any apply, on a push and on every dispatch, so a plan-only run shows the same verdict.

- **Allowlist.** Each resource change must be exactly `["no-op"]`, `["create"]`, `["read"]`, `["update"]` or, on manual dispatch only, `["forget"]`. Anything with `"delete"` fails, so replacements and deposed objects fail too, in every module. An errored, incomplete or deferred plan fails.
- **Console-managed IAM.** A change other than `no-op` (or `forget` on dispatch) to `module.github_oidc`, `aws_iam_role.api_execution` or `aws_iam_role_policy.api_execution` fails: the console and the code differ.
- **Output.** Only addresses and actions, never values. The plan JSON stays in `RUNNER_TEMP` and is removed.
- **Why.** The CI role has no delete action (except `s3:DeleteObject` on the state lock file). A delete goes through [Delete and recreate a resource](#delete-and-recreate-a-resource); a `removed` block through [Forget a resource](#forget-a-resource).
- **Tests.** `scripts/test/test-check-stage-plan.sh`, in the `Terraform` CI job.

## Logs, throttling and routes

- **Logs.** Log group `/aws/lambda/stage-certlab-api`, created by Terraform before the function, 7-day retention, standard tags. Lambda format `Text`; each pino line is one JSON object with the request ID.
- **Throttling.** 5 requests/s and burst 10 on `$default`. No reserved concurrency.
- **Routes.** `GET /health` and the auth routes `ANY /auth/{proxy+}`, `GET /v1/me` and `OPTIONS /v1/me` ([Exposure point](../commands/stage-auth-rollout.md#exposure-point)), no catch-all. Any other path gets the API Gateway 404 without invoking the Lambda. With `AUTH_ENABLED=false`, the auth routes reach the Lambda and get the application 404.

## Stage URL before and after the domain

- **Single source.** CI reads the URL from `terraform output -raw api_url` (`https://api.stage.certlab.app`), masks it with `add-mask`, and never writes it to the job summary.
- **API id out of the log.** `scripts/mask-stage-api.sh` masks the id and default URL before `terraform init`. `plan` and `apply` run through `scripts/run-redacted.sh`, which pipes both streams through `scripts/redact-terraform-output.sh` and keeps Terraform's exit status.
- **Safety net.** `Check the log redaction` (`scripts/check-terraform-log-redaction.sh`) runs after the apply, also after a failed one, and fails the job if the id or an `execute-api` host is in the log. Then choose **Delete all logs** on the run and open a follow-up issue for the filter.
- **Tests.** `scripts/test/test-redact-terraform-output.sh` and `scripts/test/test-mask-stage-api.sh`. Known limit: an id printed alone on the very first apply cannot be recognized; the post-run check covers it.

## Domain sequence

All DNS of `certlab.app` stays on Cloudflare, with no Route 53 zone. The maintainer creates the records by hand, DNS only (not proxied); CI has no Cloudflare credentials.

### Domain pieces

To recreate a piece, follow this order from that piece on. Each AWS piece is its own pull request, merged only when the piece before it is in place.

| Piece | Who | What | Check |
| --- | --- | --- | --- |
| 1. Certificate | Pull request, then CI | `aws_acm_certificate.api`, DNS validation, not exportable, output `api_certificate_validation_records` | The next plan shows no change |
| 2. Validation record | Maintainer, Cloudflare | `CNAME` with the name and value of the output, kept while the certificate exists so ACM can renew it | `dig CNAME <name> +short` returns the value; ACM shows `ISSUED` |
| 3. Custom domain | Pull request, then CI | `aws_acm_certificate_validation.api` (waits up to 10 minutes), the regional domain with `TLS_1_2`, the root mapping to `$default`, sensitive output `api_domain_target` | Domain `AVAILABLE`, one mapping with an empty key, the next plan shows no change |
| 4. API record | Maintainer, Cloudflare | `CNAME` `api.stage` to the [custom domain target](#custom-domain-target) | `/health` answers 200 on the domain |
| 5. Default endpoint off | Pull request, then CI | `disable_execute_api_endpoint` on the HTTP API | The smoke test passes and the [default endpoint answers 404](../commands/stage-check.md#check-the-default-endpoint-is-disabled) |

The first custom domain of an account needs the service-linked role `AWSServiceRoleForAPIGateway`, which CI cannot create; it exists in `certlab-stage`. ACM renews the certificate while it is in use and the piece 2 record resolves. To replace it: [commands/stage-certificate.md](../commands/stage-certificate.md).

### Custom domain target

The `api.stage` CNAME points to `d-<id>.execute-api.us-east-1.amazonaws.com`. The output is sensitive: read it in **API Gateway → Custom domain names → `api.stage.certlab.app` → Configurations**, or with [Check the custom domain](../commands/stage-check.md#check-the-custom-domain). Keep it in your terminal; issues and pull requests do not need it.

## Automatic deploy runbook

`Stage Terraform` (`.github/workflows/stage-terraform.yml`) deploys stage after every merge to `main`, one run at a time. The steps, in order:

1. `Record the revision` → `Build the Lambda zip` → `Assume the CI role` → `Mask the API id` → `Terraform init` → `Terraform plan` → `Plan guard`.
2. `Check that the revision is still the tip of main` (only on a run that applies).
3. `Migrate the stage database` ([Migrations](#migrations)), the first write of the run.
4. `Check again that the revision is still the tip of main`.
5. `Terraform apply` of the saved plan → `Check the log redaction` → `Smoke test`.

### Triggers

| Trigger | Plan and guard | Migrate, apply and smoke |
| --- | --- | --- |
| Push to `main` (any merged pull request, docs-only included) | ✓ | ✓ |
| Manual dispatch from `main`, `apply` unchecked | ✓ | — |
| Manual dispatch from `main`, `apply` checked with the [reviewed plan digest](#reviewed-plan-digest) | ✓ | ✓ |
| Pull request, fork or any other branch | — | — |

- **Order of runs.** The concurrency group `stage-terraform` runs one at a time, never cancels a running one, and `queue: max` keeps every waiting run in order of waiting, not of the pushes.
- **Tip checks.** `scripts/check-stage-tip.sh` runs before the migration and again right before the apply. If `main` moved, a push run skips the rest with `Not migrated or applied: superseded by <commit>` or `Migrated, not applied: superseded by <commit>`; confirm that the newer commit's run deployed. A dispatch fails. An unreadable tip fails any run.
- **Re-runs** build and plan their own commit, so they apply only while it is the tip. To deploy again without a new commit, dispatch from `main`: first without apply, then with apply and the digest. A `[skip ci]` push starts no run. **Never re-run a run older than a merge that added resources:** its plan proposes removing them. Dispatch instead.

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
3. **Journal guard.** Fails, with the database unchanged, when two entries of `apps/api/migrations/meta/_journal.json` share a `when`, an entry is older than the one before it, or an unapplied entry is not newer than the newest applied one.
4. **Migrate.** Drizzle runs every pending migration and its journal row in one transaction; a failure rolls back the batch. A re-run is a no-op.
5. **Grants.** `apps/api/db/roles/grants.sql`, then `verify-grants.sql`; the step fails when either fails or a check is false ([Database roles](neon-stage-runbook.md#database-roles)).
6. **Report.** The log and the job summary get the applied tags and the `Schema revision`, then the `verify-grants.sql` result. An error prints only the phase and its SQLSTATE or client error code, never server text or the URL.

Tests: `apps/api/test/stage-migration.database.test.ts`, `db-roles.database.test.ts` and `stage-migration.test.ts`, in the CI `Test` job.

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

Each failure message, its meaning and the resume: [Migration failure](../commands/stage-diagnose.md#migration-failure). Stage is migrated only by an authorized run; applying SQL by hand does not replace it.

#### Fix a rejected timestamp

Change only an entry that never ran; `db:generate` does not fix it, and `drizzle.__drizzle_migrations` is never edited. Steps: [commands/stage-migration-recovery.md](../commands/stage-migration-recovery.md).

#### Migration evidence

The evidence is the authorized run. After a run that migrated, record in the issue only: the run link, its `Revision` and event, the `Schema revision` line with its `applied by this run` tags, and the `verify-grants.sql: <n> checks, 0 failed` line. Never the URL, host, endpoint ID, password or account ID.

If the run that applied a migration did not pass `verify-grants.sql`, record two runs: the first later run that passed `verify-grants.sql` with that migration in its schema, and the run whose `Migrations applied by this run` line lists the tag. When no run proves the application, keep that part of the check open. This evidence does not close the exposure gate ([What blocks exposure](auth-contract.md#what-blocks-exposure)).

### Smoke test

`scripts/smoke-stage-api.sh` calls `GET /health` on the masked `api_url`. It passes only on status 200, a body equal to `{"status":"ok"}` and an `X-Request-ID` header. It tries 6 times, waiting 5, 10, 20, 30 and 30 seconds, and prints only the reason of each failure (`no response`, `status <code>`, `unexpected body`, `missing or invalid X-Request-ID`) and, on success, the request id. `scripts/test/test-smoke-stage-api.sh` tests it offline.

### Roll back

A pull request on the current `main` that undoes only the runtime change of the bad merge. Migrations, workflows, scripts and infra stay on `main`. It works only for in-place changes. Steps: [Roll back](../commands/stage-recover-resource.md#roll-back).

### Delete and recreate a resource

For a change that forces a replacement, a `tainted` resource or the revert of such a change. The maintainer deletes in the console; agents never change AWS. Steps: [Delete and recreate a resource](../commands/stage-recover-resource.md#delete-and-recreate-a-resource).

### Forget a resource

`forget` drops a resource from the state and leaves it in AWS, only on manual dispatch with the plan reviewed; a push run fails with `forget is allowed only on manual dispatch`. Steps: [Forget a resource](../commands/stage-recover-resource.md#forget-a-resource).

## Failure, drift and rollback limits

- **Failure midway through an apply.** A created but unfinished resource is `tainted`; the next plan replaces it, the guard blocks it, and the maintainer [deletes and recreates it](#delete-and-recreate-a-resource).
- **No emergency shutdown.** A code rollback leaves the public endpoint, the invoke permission and the CI policy in place. To stop the API, the maintainer disables the workflow, waits for every running and pending run, then deletes the resources in the console, forgets them with a reviewed `removed` block and restores the previous CI policy.
- **Removing a tag or the log retention** fails with `AccessDenied`, and the guard does not catch it: [Remove a tag or the log retention](../commands/stage-console-change.md#remove-a-tag-or-the-log-retention).
- **Drift.** A plan that updates the federation or the execution role means the console and the code differ. Do not apply it; fix one side and plan again. The guard fails it.
- **Redaction filter or lock.** A Terraform step whose log ends abruptly, or a run that died, can leave the native lock file: follow [infrastructure.md](infrastructure.md#recovery), then read the log.

## HTTP contract

- `GET /health` is the liveness check, outside the `/v1` routes of the API style in [design.md](design.md).
- Application errors use `{ error: { code, message, details? } }`. `code` is stable; `message` follows `Accept-Language` (`en` or `pt-BR`, fallback `en`), stated in `Content-Language`. Clients branch on `code`.
- Local evidence: `apps/api/test/app.test.ts`, `openapi.test.ts`, `lambda.test.ts` and `request-logging.test.ts`.

## Error alarms

Four CloudWatch alarms of the stage API, to inspect in the console during tests and investigations. They have **no actions** (no notifications in the MVP) and do not decide whether a rollout is validated: the tests and the smoke test do. Each evaluates one 5-minute period with one datapoint; missing data is not breaching.

| Alarm | Metric | Threshold | What it catches |
| --- | --- | --- | --- |
| `stage-certlab-api-lambda-errors` | `AWS/Lambda` `Errors` | Sum ≥ 1 | Failed invocations: timeout, runtime crash, unhandled rejection. A handled `500` does not count |
| `stage-certlab-api-http-5xx` | `AWS/ApiGateway` `5xx`, `$default` | Sum ≥ 1 | The application `500` and API Gateway 5xx on integration failure |
| `stage-certlab-api-lambda-duration` | `AWS/Lambda` `Duration` | Maximum ≥ 8000 ms | The slowest call reached 80% of the timeout |
| `stage-certlab-api-lambda-throttles` | `AWS/Lambda` `Throttles` | Sum ≥ 1 | The account concurrency limit. The API Gateway `429` is not counted |

- **Code and tests:** `infra/envs/stage/alarms.tf`, `infra/envs/stage/tests/alarms.tftest.hcl` and `scripts/test/test-stage-ci-policy.sh`. CI permissions: [github-oidc-runbook.md](github-oidc-runbook.md#phase-14-alarm-permissions). Read-only check: [Check the alarms](../commands/stage-check.md#check-the-alarms).
- **Change a threshold or period:** a pull request that edits `alarms.tf` and the values that `alarms.tftest.hcl` asserts.
- **Add an action:** not possible for the CI role; it needs its own decision and a CI policy change.
- **Remove an alarm:** the CI role has no `cloudwatch:DeleteAlarms`, so [forget it first](../commands/stage-recover-resource.md#forget-one-alarm). Keep the CI policy while any alarm remains ([Stop managing all four alarms](../commands/stage-recover-resource.md#stop-managing-all-four-alarms)).

## Rules preserved from the existing pipeline

- **Pull requests** run only the checks in [ci.md](ci.md), with no AWS credentials and no `environment: stage`.
- **Mutual exclusion.** Every workflow that writes the stage state uses the concurrency group `stage-terraform`; the native S3 lock is the second barrier.
- **Plan retention.** The plan file stays on the runner, never uploaded.
- **Identity.** Only a job with `environment: stage` on `main` assumes the role, and the role cannot change its own trust or permissions.
- Importing other manual resources and widening the CI role follow their own issue, with the plan reviewed first.
