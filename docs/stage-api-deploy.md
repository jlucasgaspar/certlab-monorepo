# Stage API deploy contract (phase 1.3)

This is the single source of the contract for the API in stage: how it is built, deployed, operated, diagnosed and recovered, and who does what. The code lives in `infra/envs/stage`, `apps/api/scripts/package-lambda.mjs`, `.github/workflows/stage-terraform.yml` and `scripts/`. The decisions were taken by the maintainer in LAB-30 (2026-12-03) and delivered by LAB-31 to LAB-34 and LAB-37; the record of the first deploy and of the domain rollout is archived in Linear ([where to find it](../README.md#project-history-and-archived-records)).

Related pages: the CI identity, its trust policy and the IAM permission matrix are in [github-oidc-runbook.md](github-oidc-runbook.md#expanding-the-permissions); the pull request checks are in [ci.md](ci.md); naming, tags and private identifiers are in [stage-bootstrap.md](stage-bootstrap.md); the decisions behind this page are [ADR-0003](adr/0003-backend-typescript-hono.md) and [ADR-0006](adr/0006-infrastructure-aws-terraform.md).

The repository is public. This page uses placeholders such as `<account-id>`. Never replace them in the repository, in an issue or in a pull request. The domain `certlab.app` is public and is written out ([design.md, Domain](design.md#61-domain)).

## Summary of decisions

| Topic | Decision |
|---|---|
| Runtime | AWS Lambda managed runtime `nodejs26.x`, architecture `arm64`. |
| Build target and development | esbuild target `node26`; Node.js 26 for development (`.nvmrc`). |
| Artifact | One ESM bundle and a deterministic zip, referenced by Terraform with `filename` and `source_code_hash`. No `archive` provider, artifact bucket or `update-function-code`. |
| Rollback | A pull request on the current `main` that undoes only the runtime change ([Roll back](#roll-back)), then the pipeline deploys again. No published versions or aliases in 1.3. |
| Execution role | `stage-certlab-api`, created by the maintainer in the console, adopted by Terraform with `import`. CI only reads it and passes it. |
| Deletion | The CI role has no delete action. A plan with `delete` is blocked before any apply, also on manual dispatch, and a plan with `forget` is blocked on the push to `main`. |
| Logs | Log group `/aws/lambda/stage-certlab-api` created by Terraform before the function, 7-day retention. Lambda log format `Text`, with pino writing JSON to stdout. |
| Throttling | Rate 5 requests/s and burst 10 on the `$default` stage. No reserved concurrency. |
| Routes | Only `GET /health`. No catch-all `$default` route. |
| Domain | `api.stage.certlab.app`, the custom domain of the HTTP API, with all DNS of `certlab.app` on Cloudflare ([Domain sequence](#domain-sequence)). The default `execute-api` endpoint is disabled. |
| Alarms | Four CloudWatch error alarms on the Lambda and the HTTP API, with no actions, to inspect in the console (phase 1.4, LAB-50; [Error alarms](#error-alarms)). |
| Access logs | API Gateway access logs move to phase 3, with the production alarms; stage has none. |

## Runtime, architecture and build target

- **Lambda runtime:** `nodejs26.x` (Amazon Linux 2023), architecture `arm64`.
- **Build target:** esbuild `node26`.
- **Development:** Node.js 26, pinned by `.nvmrc`; `engines` in the root `package.json` requires `>=26`.

Both were verified in practice on the first deploy (LAB-33, 2026-12-11): the pinned Terraform AWS provider accepts `nodejs26.x`, and Lambda created the function with it in `us-east-1`. A later runtime change is its own decision, recorded here and in `docs/design.md`; if the Terraform provider rejects a runtime value, update the provider and the lock file instead of changing the runtime.

## Artifact, change detection and rollback

**Build.** A script of the API workspace bundles the Lambda entry point into one ESM file with esbuild and writes a zip. The zip is deterministic: the entries are sorted, and timestamps, permissions and ownership are fixed. The script runs in the same workflow run as the plan, before it, on the runner, on every push and dispatch. The zip is a build output, never committed and never uploaded as an artifact. The build uses the locked dependencies (`pnpm install --frozen-lockfile`), so the esbuild version is pinned by the lock file. The script must prove reproducibility: building the same commit twice produces the same zip hash.

**Terraform.** The function resource references the zip with `filename` and `source_code_hash = filebase64sha256(...)`. There is no `archive` provider, no S3 bucket for artifacts and no `aws lambda update-function-code` call in CI. `terraform init` keeps `-lockfile=readonly` and this contract adds no provider.

**Change detection.** A code change changes the bundle, so its hash changes and the plan shows an in-place update of the function. Two consecutive plans without a code change show no diff for the function. `scripts/validate-terraform.sh` must keep passing in a pull request, where no zip exists. `terraform validate` fails with `Call to function "filebase64sha256" failed` when a literal path points to a missing file. The mechanism chosen is a variable, `lambda_package_path` in `infra/envs/stage/variables.tf`, with the default `../../../apps/api/dist/lambda-package/lambda.zip`. `terraform validate` treats the variable as unknown, so it never reads the file, and a plan reads the default, so a plan without the zip fails with a clear error instead of planning an empty function. The zip is therefore never needed offline and never generated by the validation script. The proof is running `scripts/validate-terraform.sh` on a clean checkout with no `apps/api/dist`.

**Where the build runs.** The workflow installs dependencies (`pnpm install --frozen-lockfile`) and builds the zip before it assumes the AWS role, so no dependency lifecycle script or build step ever runs with AWS credentials. The script is `pnpm --filter @certlab/api package:lambda` (`apps/api/scripts/package-lambda.mjs`). It writes `apps/api/dist/lambda-package/index.mjs` (the handler is `index.handler`) and `lambda.zip`. The zip has one entry, stored without compression, with a fixed timestamp (1980-01-01) and fixed permissions, so its bytes do not depend on the zlib version. The bundle defines `require` for CommonJS dependencies, which pino (LAB-32) needs: the application writes JSON to stdout with no transport and no worker thread, and the bundle test imports the built file and runs the handler.

**One writer.** Terraform is the only writer of the function code. Because CI never updates the code outside Terraform, the console, Terraform and CI cannot drift on the code.

**Provision, update, recover.**

- Provision: the first apply creates the function from the zip built in that run.
- Update: merge to `main`; the pipeline builds, plans and applies the same saved plan.
- Recover the previous version: follow [Roll back](#roll-back). The pull request undoes only the runtime change of the merge on the current `main`, and the pipeline builds that `main` and applies the in-place update. The hash returns to the previous value only when no later change touched the package and the toolchain is unchanged. Published versions and aliases are outside 1.3, so there is no instant switch back. The recovery time is therefore not instant: it includes the pull request with the revert, its checks and the Code Owner approval from the second account before the merge to `main`, followed by the pipeline run. This is an accepted consequence of having no versions and aliases in 1.3.
- Limit: this only works for in-place changes. See [Failure, drift and rollback limits](#failure-drift-and-rollback-limits).

## Execution role and bootstrap

The Lambda execution role is a console-created resource that Terraform adopts, following the same pattern as the OIDC federation in [github-oidc-runbook.md](github-oidc-runbook.md#recreate-the-federation-administrator-recovery).

- The maintainer creates `stage-certlab-api` in the console, as `admin` on `certlab-stage`, with the exact values of the Terraform code: name `stage-certlab-api`, path `/`, trusted service `lambda.amazonaws.com`, a description stated by the code, the four standard tags (`project`, `environment`, `managed-by`, `owner`) from [stage-bootstrap.md](stage-bootstrap.md#naming-and-tags) with `managed-by = terraform`, exactly as for the federation, because Terraform adopts the role and its `default_tags` apply that value (a different value would show as a tag update that the CI role cannot apply), and one inline policy named `stage-certlab-api`, no managed policy. The description and the four tags belong to the role only: an inline policy has neither.
- The inline policy allows only `logs:CreateLogStream` and `logs:PutLogEvents` on the log group of the function (see the [matrix](github-oidc-runbook.md#phase-13-permission-matrix)). It has no `logs:CreateLogGroup`, so Lambda cannot create a log group without retention.
- Phase 1.4 (LAB-52) adds `ssm:GetParameter` on `/certlab/stage/database/runtime-url` only, the runtime URL of the stage database. The parameter uses the AWS managed key `aws/ssm`, which every principal of the account can use through SSM, so the policy has no KMS action. The function never reads `/certlab/stage/database/migration-url`. The maintainer applies this statement in the console right before the merge that adds it, as [Database roles](neon-stage-runbook.md#maintainer-procedure) describes.
- LAB-54 adds `ssm:GetParameter` on `/certlab/stage/auth/secret` only (`ReadAuthSecret`), the Better Auth secret, with the same key and no KMS action. The maintainer applies the document below in the console right before the merge that adds it; otherwise the plan shows an update of the inline policy and the [deletion guard](#deletion-guard) stops the run before the apply.
- Exact values (also in the code, `infra/envs/stage/api.tf`). The maintainer pastes these documents as they are, replacing only `<account-id>`:
  - Description: `Execution role of the stage Certlab API Lambda function.`
  - Maximum session duration: 1 hour (the default). No managed policy, no permissions boundary.
  - Trust policy (no `Sid`, which is what the console creates for the Lambda use case):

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

  - Inline policy `stage-certlab-api`:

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

- Terraform declares the role and its inline policy and adopts them with `import` blocks in `infra/envs/stage/imports.tf`: the role (`stage-certlab-api`) and the inline policy (import ID `stage-certlab-api:stage-certlab-api`). A plan against a state that does not have them yet shows these two imports.
- CI receives read access to that role and `iam:PassRole` on its exact ARN, with `iam:PassedToService = lambda.amazonaws.com`. CI does not create IAM roles, and every change to the execution policy goes first through the console, exactly like the CI role itself.
- The CI policy is the document rendered by `infra/modules/github-oidc` ([generate it](github-oidc-runbook.md#generate-the-policy-documents)).
- The maintainer applies every widened CI inline policy in the console, because the CI role cannot change its own policy. The order, as for every widening, is: pull request reviewed, console, then CI apply ([Apply a policy change in the console](github-oidc-runbook.md#apply-a-policy-change-in-the-console-administrator)).

## Auth settings and secret (phase 1.4)

The function gets the auth settings of [docs/auth-contract.md](auth-contract.md#configuration-per-environment) as environment variables from `infra/envs/stage/api.tf`: `AUTH_ENABLED`, `AUTH_SECRET_VERSION`, `AUTH_BASE_URL`, `AUTH_TRUSTED_ORIGINS`, `AUTH_COOKIE_PREFIX`, `AUTH_SECURE_COOKIES`, and the names (never the values) of its two SSM parameters, `AUTH_SECRET_PARAMETER` and `DATABASE_URL_PARAMETER`. The variables of the app are described in [apps/api/README.md](../apps/api/README.md#settings).

- **`AUTH_ENABLED`** (`var.auth_enabled`, default `false`). With `false`, the function reads no secret and opens no database connection, `/auth/*` has no route and no CORS, and `GET /health` behaves as before. LAB-64 sets it to `true` in the pull request that exposes the routes. Setting it back to `false` is the fast rollback of [Roll back](auth-contract.md#roll-back).
- **With `true`**, the function reads `/certlab/stage/auth/secret` and `/certlab/stage/database/runtime-url` at cold start, before it serves any request. A missing parameter, an empty value, a secret shorter than 32 characters or a denied read stops the cold start with one log line that names the setting (`setting` and, for a failed read, `errorType`), never a value. The execution environment then serves nothing, `GET /health` included, so a pull request that sets `true` merges only after the secret exists and the `ReadAuthSecret` statement is in the console.
- **`AUTH_SECRET_VERSION`** (`var.auth_secret_version`, default `1`) is not read by the code. Raising it in a pull request changes the function configuration, so Lambda replaces every execution environment and the new ones read the current secret: step 2 of the rotation in [Roll back](auth-contract.md#roll-back).
- `infra/envs/stage/tests/auth-settings.tftest.hcl` checks the exact variables, both values of `AUTH_ENABLED` and a new secret version, offline.

### Create the auth secret

The maintainer creates the parameter once, before the pull request that sets `AUTH_ENABLED` to `true`, as `admin` with `certlab-stage-read-write` on `certlab-stage`: **Systems Manager → Parameter Store → Create parameter**, name `/certlab/stage/auth/secret`, tier Standard, type `SecureString`, KMS key `alias/aws/ssm`, the [standard tags](stage-bootstrap.md#naming-and-tags) with `managed-by = manual`, and a value of at least 32 random characters generated by the password manager. The value is never typed in a shell, written to a file or sent to a ticket. A rotation stores a new value in the same parameter and then raises `AUTH_SECRET_VERSION`; record the date only.

## Deletion guard

- The CI role has no delete action for any resource of this contract, including sub-resources such as the Lambda invoke permission and the log group. The only delete action it keeps is `s3:DeleteObject` on the native lock file of the state, which Terraform needs to release the lock.
- Mechanism: after `terraform plan -out=tfplan`, the step `Plan guard` runs `terraform show -json tfplan` and `scripts/check-stage-plan.sh`, which fails if any `resource_changes[].change.actions` contains `"delete"`. This covers `["delete"]`, `["delete","create"]` and `["create","delete"]`, so replacements are blocked too, in the root module and in child modules, and also a deposed object left by an earlier replacement. On the push to `main` it also fails on `["forget"]`. The check is an allowlist: each change must be exactly `["no-op"]`, `["create"]`, `["read"]`, `["update"]` or, on manual dispatch only, `["forget"]`, so an action that Terraform adds later fails until this page and the script accept it. A plan that is errored, incomplete, has deferred changes or is not the expected JSON fails too.
- The guard runs before `terraform apply`, on the push to `main` and on manual dispatch, also on a dispatch without apply, so a plan-only run shows the same verdict as the apply run.
- `"forget"` (a `removed` block with `destroy = false`, as in the [rollback and removal](github-oidc-runbook.md#rollback-and-removal) procedure) is accepted only on manual dispatch with a reviewed plan. On the push to `main` the guard fails it, so the run of the merge that adds the `removed` block fails at the guard by design. See [Forget a resource](#forget-a-resource).
- **Drift of the console-managed IAM resources.** The guard also fails, in both modes, when the CI federation (`module.github_oidc`) or the execution role of the API (`aws_iam_role.api_execution`, `aws_iam_role_policy.api_execution`) has any change other than `["no-op"]` or a `["forget"]` on manual dispatch. Such a plan means the console and the code differ (see [Drift](#failure-drift-and-rollback-limits)), and the CI role has no IAM write action to apply it, so without this check the apply would fail midway after changing other resources.
- It prints only resource addresses and actions, never planned values. The JSON of the plan stays in `RUNNER_TEMP`, is removed at the end of the step and is never uploaded. `scripts/test-check-stage-plan.sh` tests the guard offline with real plans from a throwaway configuration (`terraform_data` and a local state, planned and never applied against stage) and with edge cases of the JSON; the `Terraform` CI job runs it.
- A change that needs a delete reaches stage only through the flow in which the maintainer deletes the resource in the console and the next plan creates it again ([Delete and recreate a resource](#delete-and-recreate-a-resource)).

## Logs, throttling and routes

- **Log group.** Terraform creates `/aws/lambda/stage-certlab-api` before the function (`depends_on`), with 7-day retention and the standard tags. Without `logs:CreateLogGroup` on the execution role, the function cannot create an unmanaged group without retention.
- **Log format.** The Lambda logging format is `Text`. The application uses pino and writes JSON lines to stdout, so each line is one JSON object with the request ID (LAB-32).
- **Throttling.** The `$default` stage of the HTTP API uses a rate of 5 requests/s and a burst of 10. The Lambda has no reserved concurrency.
- **Routes.** Stage exposes only `GET /health`. There is no catch-all `$default` route, so any other path receives the API Gateway 404 without invoking the Lambda. The application 404 envelope exists only in the application and is covered by local tests (LAB-31). Evidence of a 404 in stage must say which of the two sources answered (see [Read-only evidence](#read-only-evidence)).

## Stage URL before and after the domain

- **Single source.** Every use of the URL in CI, including the smoke test, starts from `terraform output -raw api_url`.
- **API id in logs.** Terraform prints the HTTP API id (`[id=...]`) on create and on every refresh, it can appear in a diff (`api_id`, the `source_arn` of the invoke permission, `invoke_url`) and in an error that quotes an API Gateway URL, and the default URL is derived from it. Two layers keep it out of the public Actions log:
  1. **Redaction of the Terraform output.** The `plan` and `apply` steps run through `scripts/run-redacted.sh`, which pipes Terraform's output (both streams) through `scripts/redact-terraform-output.sh`. The filter learns the id from the `aws_apigatewayv2_api...[id=...]` line and replaces it everywhere in the following lines, and it also replaces the id in any `execute-api` host name or ARN, in `/apis/<id>` paths and in `api_id = "..."`, with `***`. It changes nothing else, keeps the exit status of Terraform (`pipefail`) and fails the step if the filter fails, so the output is never printed unfiltered. This is the only filtering of Terraform output, and it exists because the first apply creates the id after any mask could know it. The filter, the wrapper and the post-run check are tested offline by `scripts/test-redact-terraform-output.sh` (realistic output of a first apply, of an apply that fails after the API was created, and of a later plan; run by the `Terraform` CI job).
  2. **Mask before `terraform init`.** Every dispatch runs `scripts/mask-stage-api.sh`, which looks the API up by name with `aws apigatewayv2 get-apis` (the `apigateway:GET` on `/apis` that the matrix already grants) and masks the id and the `https://<id>.execute-api.<region>.amazonaws.com` URL for the GitHub runner. It prints nothing else and succeeds when the API does not exist yet. `scripts/test-mask-stage-api.sh` tests it.

  Scope and limits of the redaction. In scope, each with an offline test: the id known from the start (when the API already exists, `scripts/mask-stage-api.sh` passes it to the filter through `STAGE_API_IDS` in `GITHUB_ENV`, never to the log), case-insensitive matching in the filter and in the check, `execute-api-fips` hosts, the `[id=..., 10s elapsed]` form, provider errors that quote the id in parentheses (`reading API Gateway v2 API (<id>)`), execute-api ARNs, `/apis/<id>` paths and the `%2Fapis%2F<id>` form that an SDK URL for a tags call would contain. Diagnostic messages of the filter and the check never contain the id. Documented limits: an id printed on its own before anything identifies it on the very first apply (when no id is known yet), and URL-encoded forms that this flow does not produce, cannot be recognized by a filter; the post-run check is the safety net for them. The filter uses `index()` and a bounded walk instead of open-ended regular expressions, so long lines stay linear (a 200 KB line is tested).

  After the apply, the step `Check the log redaction` runs `scripts/check-terraform-log-redaction.sh`, also after a failed apply. It looks up the API id and fails the job if the id or an unredacted `execute-api` host name is in the redacted log. Deleting the logs of the run is therefore a **fallback**, only when that step fails: open the run in GitHub, choose **Delete all logs**, keep your notes on the run, and open a follow-up issue for the filter.
- **Domain.** The output is `https://api.stage.certlab.app`, built from the API mapping, and the API sets `disable_execute_api_endpoint`, so the default endpoint rejects every call. The output stays sensitive: the workflow masks the value with `add-mask` before using it, it never goes to the job summary, and the smoke test uses it. Evidence in issues and pull requests records only status codes and dates. The account ID, the API id, the `execute-api` host names and the state bucket name stay out of logs and evidence.

## Domain sequence

Cookies in phase 1.4 need the API and the future web UI of stage to share the same site over HTTPS, so the API answers on `api.stage.certlab.app`. All DNS stays on Cloudflare, with no Route 53 hosted zone ([design.md, Domain](design.md#61-domain)). The maintainer creates the two stage records by hand, and CI needs no Cloudflare credentials.

### Domain pieces

The domain has five pieces, in dependency order. To recreate one, follow the same order from that piece on. To recreate the certificate, follow [Replace the certificate](#replace-the-certificate): ACM does not delete a certificate that the custom domain uses. Every merge to `main` applies (see [Triggers](#triggers)), so a change to an AWS piece is its own pull request, merged only when the piece before it is in place. Every widening of the CI policy follows the usual order: pull request reviewed, the maintainer applies the policy rendered by the code in the console, then the merge.

| Piece | Who | What | Check |
|---|---|---|---|
| 1. Certificate | Pull request, then CI | `aws_acm_certificate.api` for `api.stage.certlab.app` in `us-east-1`, DNS validation, not exportable, and the output `api_certificate_validation_records`. CI statements `RequestApiCertificate` and `ManageApiCertificate` ([matrix](github-oidc-runbook.md#phase-13-permission-matrix)). | The next plan shows no change. |
| 2. Validation record | Maintainer, Cloudflare | One `CNAME` in the `certlab.app` zone with the name and value of the output. DNS only (not proxied), kept for as long as the certificate exists, so ACM can renew it. | `dig CNAME` of the record name returns the value of the output, and ACM shows the certificate as `ISSUED`. |
| 3. Custom domain | Pull request, then CI | `aws_acm_certificate_validation.api` (waits up to 10 minutes for `ISSUED`), the regional domain name `api.stage.certlab.app` with `TLS_1_2`, the mapping of the root to `$default`, and the sensitive output `api_domain_target`. CI statements `ManageApiDomain`, `CreateApiMapping`, `CreateApiDomain` and `CreateApiDomainWithCertificateAndTags` ([matrix](github-oidc-runbook.md#phase-13-permission-matrix)). Needs piece 2. | The domain is `AVAILABLE`, the mapping has an empty key and the stage `$default`, the certificate is in use and `ELIGIBLE` for renewal, and the next plan shows no change. |
| 4. API record | Maintainer, Cloudflare | `CNAME` `api.stage` to the target host name of piece 3 ([Custom domain target](#custom-domain-target)), DNS only (not proxied). | `https://api.stage.certlab.app/health` answers 200, `{"status":"ok"}` and `X-Request-ID`. |
| 5. Default endpoint off | Pull request, then CI | `api_url` is `https://api.stage.certlab.app` and the HTTP API sets `disable_execute_api_endpoint`. The update is a `PATCH` on the API, in `WriteHttpApi`. | The smoke test passes on the domain, the default endpoint rejects `/health` ([Read-only evidence](#read-only-evidence)) and the next plan shows no change. |

**Service-linked role.** The first `CreateDomainName` in an account needs the API Gateway service-linked role `AWSServiceRoleForAPIGateway`, and the CI role cannot create IAM roles: without the role, the apply of piece 3 fails with `Caller does not have permissions to create a Service Linked Role` before the domain exists. It already exists in `certlab-stage`. The production account of phase 3 needs it before its first custom domain: the maintainer creates it once, in CloudShell with the account's read-write permission set, then re-runs the job:

```sh
aws iam create-service-linked-role --aws-service-name ops.apigateway.amazonaws.com
```

### Validation record

Terraform prints outputs only at the end of a successful apply. While an apply waits for `ISSUED`, and after that wait times out, the log has no `Outputs:` yet, so read the record directly from ACM. An older certificate for the same name can still exist, so the block below never guesses which one is current: it reports only the certificate created after the attempt started.

1. Right before the action that creates the certificate (the console request, or the dispatch whose apply creates it), record the start of the attempt in the shell where you will run the block: `export ATTEMPT_STARTED="$(date -u +%s)"`.
2. Run the block from the repository root, in bash. It drops any exported AWS credentials and passes `--profile certlab-stage-read` to every call. It lists every certificate for `api.stage.certlab.app`, in any status, with its certificate ID (the **Certificate ID** column of the ACM console, the last part of the ARN), its creation time, its status, whether it is in use (`unknown` when ACM leaves out that optional field), and whether it belongs to this attempt. Then it describes the certificate of this attempt and checks its validation record in public DNS.
3. It succeeds only when exactly one certificate was created since `ATTEMPT_STARTED`, that certificate is `ISSUED` and its record resolves to the ACM value. Otherwise it fails and prints why; `FAILED` and `VALIDATION_TIMED_OUT` never become `ISSUED`, so they need a new attempt.

The ARN contains the account ID, so it stays in a variable and is never printed, and AWS CLI errors go through the mask of `scripts/compare-iam-policy.sh`. The certificate IDs hold no account ID, but they stay in your terminal, like the custom domain target: they are not needed in issues or pull requests.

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

The printed `name` and `value` are the piece 2 record (public values: the record becomes public DNS anyway). Before the pull request of piece 3 is merged, the block must succeed. After a successful apply, the output `api_certificate_validation_records` shows the same record. The certificate is not exportable, and ACM renews it automatically while it is in use and the validation record resolves.

### Custom domain target

The target of the `api.stage` CNAME is the API Gateway domain name of the custom domain, `d-<id>.execute-api.us-east-1.amazonaws.com`. The output `api_domain_target` is sensitive, so the apply log prints `<sensitive>`; the log redaction would also rewrite the `execute-api` host name. Read it in the console (**API Gateway → Custom domain names → `api.stage.certlab.app` → Configurations → API Gateway domain name**, in `us-east-1`) or with the read-only profile:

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
```

Expect the status `AVAILABLE` and one mapping with an empty key and the stage `$default`. `certificateId` is the ID of the certificate the domain uses, the one to note before a certificate replacement. The target becomes public DNS with the CNAME and is not the HTTP API id, which still stays out of issues and pull requests. After piece 4, check the record and the API through the domain:

```sh
dig CNAME api.stage.certlab.app +short
curl -s -i https://api.stage.certlab.app/health 2>/dev/null
```

`dig` must return the target, and `curl` must show `HTTP/2 200`, an `X-Request-ID` header and `{"status":"ok"}`.

### Replace the certificate

ACM rejects deleting a certificate while the custom domain uses it. The custom domain changes its certificate in place, so the plan never lists the domain as a dependent to delete with the certificate. A plan that replaces `aws_acm_certificate.api` is blocked by the [deletion guard](#deletion-guard), and the maintainer moves the domain off the old certificate before deleting it. `aws_acm_certificate_validation.api` is a Terraform waiter with no object in AWS, so there is nothing to delete for it in the console. Agents never run these steps.

Follow [Delete and recreate a resource](#delete-and-recreate-a-resource): hold the runs (its step 2), then replace its step 3 with one of the two sequences below, and end with its steps 4 and 5 (reviewed plan, then apply with the digest). The console steps run as `admin` with `certlab-stage-read-write` on `certlab-stage`, in `us-east-1`.

Identify each certificate by its exact certificate ID, never by its place in a list: two older certificates for the same name look alike there. Delete only an ID that the [check below](#check-a-certificate-before-deleting-it) has just passed, and match that ID in **ACM → List certificates** before you choose **Delete**.

#### Check a certificate before deleting it

Run it with the ID in `CERT_ID`, from the repository root, in bash. It reads the account of the read-only profile into a variable and builds the ARN in memory without printing it. It succeeds only when the certificate is for `api.stage.certlab.app` and ACM returns its association list explicitly and empty:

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

With AWS provider 6.74 (pinned in `infra/envs/stage/.terraform.lock.hcl`; recheck this after an upgrade), refresh drops `aws_acm_certificate.api` from the state when ACM no longer finds the certificate, and drops `aws_acm_certificate_validation.api` when its certificate is missing or not `ISSUED`. Once the original certificate is deleted, the next plan therefore creates both again instead of replacing them, and the [deletion guard](#deletion-guard) lets it through. The domain takes its `certificate_arn` from the waiter, so the plan shows it as known after apply, and the domain switches only once the new certificate is `ISSUED`. Never add a `removed` block ([Forget a resource](#forget-a-resource)) for the certificate or the waiter: both stay declared in `infra/envs/stage/domain.tf`, and Terraform rejects that plan with `Removed resource still exists`.

In both sequences, if the wait of an apply for `ISSUED` times out, the certificate of that attempt exists but the waiter is not in the state. Keep the same `ATTEMPT_STARTED`, fix the record in Cloudflare and rerun the validation record block until it succeeds, then repeat steps 4 and 5 of the procedure (a new plan, a new digest). That plan, with `0 to destroy`, creates only the waiter and updates the domain in place (swap first), or creates the waiter, the domain and the mapping (domain recreated).

**A blocked replacement.** If a plan replaces or deletes the certificate or the waiter, the guard blocks it; do not dispatch with apply. Run the validation record block with the same `ATTEMPT_STARTED`, and look for the line `aws_acm_certificate.api is tainted, so must be replaced` in the plan log.

- With that line and a certificate of this attempt in the list, the block names the new certificate: it is tainted (its creation failed after ACM returned its ID) and the domain does not use it. [Check](#check-a-certificate-before-deleting-it) it with its ID in `CERT_ID`, delete exactly that ID, and plan again; the new plan creates it again.
- Otherwise, the original certificate still exists. Finish the step that deletes it, and plan again.

**Swap first, when the custom domain stays.** Stage keeps answering.

1. Run the [Custom domain target](#custom-domain-target) block and note its `certificateId`: the ID of the original certificate. Then run `export ATTEMPT_STARTED="$(date -u +%s)"` and **ACM → Request** a public certificate for `api.stage.certlab.app` with DNS validation. This temporary certificate stays outside Terraform.
2. Run the validation record block: the certificate of this attempt is the temporary one. Note its ID: the ID of the temporary certificate. If its record differs from the piece 2 record, add it in Cloudflare too, keeping the existing one. Run the block again until it succeeds. If the temporary certificate ends in `FAILED` or `VALIDATION_TIMED_OUT`, [check](#check-a-certificate-before-deleting-it) it with its ID in `CERT_ID`, delete exactly that ID, and start again at step 1.
3. **API Gateway → Custom domain names → `api.stage.certlab.app` → Configurations → Edit**: choose the certificate with the ID of the temporary certificate and save. The domain keeps its target host name, so the piece 4 record does not change. Run the Custom domain target block again: `certificateId` must now be the ID of the temporary certificate.
4. Run the [check](#check-a-certificate-before-deleting-it) with the ID of the original certificate in `CERT_ID`. ACM can take a few minutes to drop the association, so repeat it until it succeeds. Then delete exactly that ID in ACM.
5. In step 4 of the procedure, the reviewed plan creates `aws_acm_certificate.api` and `aws_acm_certificate_validation.api` and updates `aws_apigatewayv2_domain_name.api` in place, with `0 to destroy`. If the guard blocks it instead, follow **A blocked replacement** above. Run `export ATTEMPT_STARTED="$(date -u +%s)"` right before the dispatch of step 5. While its apply waits for `ISSUED`, run the validation record block: the certificate of this attempt is now the one of Terraform. Add its record in Cloudflare if it differs. The domain keeps using the temporary certificate until that apply ends, so stage keeps answering, also when the wait times out.
6. After the apply, run the Custom domain target block: `certificateId` must be the ID of the Terraform certificate, not the temporary one. Run the [check](#check-a-certificate-before-deleting-it) with the ID of the temporary certificate in `CERT_ID` until it succeeds, then delete exactly that ID. Remove from Cloudflare any validation record that no remaining certificate uses.

**Domain recreated, when the custom domain is replaced too or no temporary certificate can be issued.** Stage stops answering on `api.stage.certlab.app` from step 1 until step 4.

1. Run the [Custom domain target](#custom-domain-target) block and note its `certificateId`: the ID of the original certificate. Delete the API mapping, then the custom domain `api.stage.certlab.app`. Run the [check](#check-a-certificate-before-deleting-it) with that ID in `CERT_ID` until it succeeds, then delete exactly that ID.
2. In step 4 of the procedure, the reviewed plan creates the certificate, the waiter, the domain and the mapping, with `0 to destroy`. If the guard blocks it instead, follow **A blocked replacement** above. Run `export ATTEMPT_STARTED="$(date -u +%s)"` right before the dispatch of step 5. While its apply waits for `ISSUED`, run the validation record block and fix the piece 2 record in Cloudflare if it changed.
3. **Expect the first smoke test to fail.** The workflow runs the smoke test right after the apply, against `https://api.stage.certlab.app`, while the piece 4 `CNAME` still points to the target of the deleted domain. After its retries ([Smoke test](#smoke-test)) it fails with `no response` or a non-200 `status`. This failure is expected here. Confirm the apply itself ended: in that run, the step `Terraform apply` succeeded and the only failed step is `Smoke test`. If `Terraform apply` failed instead, read [Diagnosis](#diagnosis) first.
4. Read the new target in [Custom domain target](#custom-domain-target) (status `AVAILABLE`, one mapping of an empty key to `$default`), and update the piece 4 `CNAME` in Cloudflare to it. Wait until both `dig CNAME api.stage.certlab.app +short @1.1.1.1` and `dig CNAME api.stage.certlab.app +short @8.8.8.8` return the new target, then run the checks after piece 4 in [Custom domain target](#custom-domain-target).
5. Validate with the workflow on the current configuration: repeat steps 4 and 5 of the procedure. The plan must show no change, and the dispatch with its new digest applies nothing and runs the smoke test, which must pass.

Both sequences end with the checks of pieces 2 to 4 in the [table](#domain-pieces), run with the [validation record](#validation-record) block and the commands of [Custom domain target](#custom-domain-target). The smoke test must pass, and the next plan must show no change.

## Technical defaults and cost

- Lambda with 256 MB of memory and a 10 s timeout.
- HTTP API with payload format 2.0 and the `$default` stage with `auto_deploy`.
- The Lambda invoke permission is limited to the route `GET /health` through the `source_arn` of the permission.
- No NAT Gateway, ALB, VPC, reserved or provisioned concurrency.
- **Cost.** The API in stage is expected to cost close to USD 0 at the expected volume. The domain adds only the annual registration: its DNS stays on Cloudflare, with no Route 53 hosted zone (which would cost USD 0.50 per month), and the non-exportable public ACM certificate and the custom domain of the HTTP API have no charge of their own. Cloudflare does not charge for DNS queries on the Free, Pro and Business plans; on Enterprise, queries are part of a custom quote ([Cloudflare DNS FAQ](https://developers.cloudflare.com/dns/faq/#does-cloudflare-charge-for-or-limit-dns-queries)). [ADR-0006](adr/0006-infrastructure-aws-terraform.md) requires each pull request that adds a paid resource to include its monthly estimate, so each implementing pull request carries its own estimate.
- Every `Resource: "*"` in an IAM statement is justified in the pull request that adds it. The ones of this contract are in the [matrix](github-oidc-runbook.md#phase-13-permission-matrix).

## Automatic deploy runbook

`Stage Terraform` (`.github/workflows/stage-terraform.yml`) deploys stage after every merge to `main`, in the order and under the rules of [Rules preserved from the existing pipeline](#rules-preserved-from-the-existing-pipeline).

### Triggers

| Trigger | Plan and guard | Migrate, apply and smoke |
|---|---|---|
| Push to `main` (a merged pull request, also one that changes only docs) | ✓ | ✓ |
| Manual dispatch from `main`, `apply` unchecked | ✓ | — |
| Manual dispatch from `main`, `apply` checked and the [reviewed plan digest](#reviewed-plan-digest) | ✓ | ✓ |
| Pull request, fork or any other branch | — | — |

- **Pull requests and forks** never run this workflow (see [Rules preserved](#rules-preserved-from-the-existing-pipeline)). The job also checks `github.ref`.
- **Order of runs.** The concurrency group `stage-terraform` runs one at a time, never cancels a running one, and, with `queue: max`, keeps every waiting run (up to 100) in the order in which each started waiting, so a dispatch or a re-run never replaces a waiting push run. That order is not the order of the pushes, so a re-run of an older run, or a run that planned while a newer commit was merged, could still migrate or apply older code over a newer deploy. `scripts/check-stage-tip.sh` reads the tip of `main` twice: in `Check that the revision is still the tip of main`, before the [migration](#migrations), and in `Check again that the revision is still the tip of main`, right before the apply, because `main` can advance while the migration runs. When the tip is not the commit of the run, a push run skips what follows with a warning and a summary line, `Not migrated or applied: superseded by <commit>` at the first check or `Migrated, not applied: superseded by <commit>` at the second; confirm that the run of that newer commit deployed it. A manual dispatch fails. When the tip of `main` cannot be read, the run fails on any event. The second check and the apply happen back to back in the same run, and no other run can apply in between. `scripts/test-check-stage-tip.sh`, run by the `Terraform` CI job, tests every case against a local repository.
- **Re-runs.** A re-run builds and plans the commit of that run, so it applies only while that commit is still the tip of `main`. To deploy again without a new commit, dispatch from `main`: first without apply, then with apply and the digest of that plan. A commit pushed with `[skip ci]` starts no run, so it is deployed only by the next push or by a dispatch. Never re-run a run of a commit older than a merge that added resources to the state, such as the LAB-50 alarms: its plan, printed before the tip check and the guard, proposes removing them with the redaction of that older commit, which does not know their values (the alarm `ApiId` dimension). Dispatch from `main` instead.
- **Which revision is live.** The run name and the job summary show the commit (`Revision`), the event and whether the run applied. The summary never contains the URL. After a passing smoke test, the summary adds `Smoke test: pass`.

### Reviewed plan digest

A manual apply must apply the plan that the maintainer reviewed, not a newer one that a second run computes. A plan without apply cannot be carried to a later run, because the plan file never leaves the runner, so the second run plans again and compares:

1. Every manual dispatch prints `Plan digest: <digest>` in the `Plan guard` step and in the job summary. `scripts/stage-plan-digest.sh` computes it as an HMAC-SHA256 of the commit of the run and of the plan changes: every resource change other than no-op, every pending move (`moved`) and import even when its action is no-op, with addresses, actions and values, and the output changes. Two plans of the same commit with the same changes have the same digest; any difference, also in a value or in the commit, changes it.
2. The maintainer reviews the plan of a dispatch without apply and copies its digest.
3. The dispatch with apply takes that digest in the `plan_digest` input. Its `Plan guard` step fails before the apply when its own plan has a different digest, or when the input is empty. If stage drifted or `main` moved between the two runs, start again from step 2.

The key is the secret `STAGE_PLAN_DIGEST_KEY` of the GitHub Environment `stage`. A plain hash of the plan, printed in a public log, could be brute-forced to recover private values such as the account ID; the key prevents that, and the digest is safe to print. Without the secret, every manual dispatch fails at `Plan guard`; a push to `main` does not use it, because it applies the reviewed code of the merge. The maintainer creates the secret once, with a random value that nobody needs to read:

```sh
openssl rand -hex 32 | gh secret set STAGE_PLAN_DIGEST_KEY --env stage --repo jlucasgaspar/certlab-monorepo
```

To rotate it, run the same command; digests printed before the rotation stop matching. `scripts/test-check-stage-plan.sh` tests the digest offline with real plans.

### Migrations

The step `Migrate the stage database` applies the versioned SQL of `apps/api/migrations` to stage. It runs only when the first tip check passed on a run that applies (a push run of the tip of `main`, or a dispatch with apply and the reviewed digest), after every read-only step and before the second tip check. It is the first write of the run and the only step that reads the migrator credential. The order and the states after a partial run are in the [auth contract](auth-contract.md#order-of-a-deploy).

1. **Read the credential.** The step reads `/certlab/stage/database/migration-url` with the OIDC role (`ReadMigrationDatabaseUrl`, [github-oidc-runbook.md](github-oidc-runbook.md)), masks it, and passes it only to `pnpm --filter @certlab/api db:migrate:stage` (`apps/api/src/db/migrate-stage.ts`). Nothing else in the run sees it. The command opens the connection from the checked fields of the URL only, never from the URL itself, and refuses a URL without `sslmode=require` (or `verify-full`, both with certificate checks), with any other query option or more than one host, and a pooled host: the lock and the transaction need a session on the direct endpoint. It also masks the host, its endpoint ID and the password. Before any write it checks that the session is `certlab_migrator`, so a privileged URL stored by mistake changes nothing.
2. **Take the lock.** A session advisory lock (`pg_advisory_lock`) serializes every migration of the database, also one that does not come from this workflow. The concurrency group already serializes the runs. A step that waits more than 2 minutes fails with `Another migration holds the lock` and changes nothing.
3. **Check the journal**, under the lock and before the migrator, which skips without an error a migration it cannot order. The step fails, and the database is not changed, when:
   - two migrations in `apps/api/migrations/meta/_journal.json` share a `when` timestamp, or a migration is older than the one before it;
   - a migration that is not applied has a timestamp older than or equal to the newest applied one. A migration counts as applied when the journal table `drizzle.__drizzle_migrations` has a row with its timestamp and the hash of its SQL file, so an applied migration whose SQL changed is reported the same way.
4. **Migrate.** `migrate` of `drizzle-orm/node-postgres/migrator` (drizzle-orm 0.45.4, pinned) runs every pending migration and its journal row in one transaction. A failure rolls back the whole batch. A migration that is already applied is a no-op, so a re-run is safe.
5. **Grant and verify.** `apps/api/db/roles/grants.sql` runs in its own transaction, then `verify-grants.sql`. The step fails when either fails or when a check is false ([Database roles](neon-stage-runbook.md#database-roles)).
6. **Report.** As soon as the migrations commit, before the grants, the log and the job summary get the tags applied by this run and the schema revision; the result of `verify-grants.sql` follows. A failed write of the job summary does not stop the grants or the verification and does not change the result of the step: the log has the same lines, and the step prints `the job summary could not be written` after the result. An error prints only the phase (`connection`, `role check`, `lock`, `journal read`, `migration`, `journal read after migration`, `grants.sql`, `verify-grants.sql`) and its SQLSTATE, or the code of a client error such as DNS, TLS or a lost connection. Never the text of the server or of the driver, which can hold the host, the role or a value of the database, and never the URL.

`apps/api/test/stage-migration.database.test.ts` runs the step in the disposable PostgreSQL 18 of the CI `Test` job, which has no AWS or stage credentials: a clean apply, a re-run, a batch whose second migration fails, a failed grant, each journal guard case with the database unchanged, two steps at the same time and the lock timeout. `apps/api/test/db-roles.database.test.ts` runs it as `certlab_migrator` with the real `grants.sql` and `verify-grants.sql`, and `apps/api/test/stage-migration.test.ts` checks the URL rules and the masks.

#### Schema revision

The job summary of a run that migrated shows, under its `Revision`:

```text
- Schema revision: `0000_auth_schema`, applied by this run: 0000_auth_schema
- verify-grants.sql: 54 checks, 0 failed
```

A later run with no new migration shows `applied by this run: none`.

The schema revision is the tag of the newest applied migration, so the summary ties the schema to the commit that the run deployed. To find the schema of stage, open the newest `Stage Terraform` run whose `Migrate the stage database` step printed a `Schema revision` line, also when the step failed later (in `grants.sql` or `verify-grants.sql`). Before you report that line, classify each later run that reached the step by its result line, the line that starts with `Migration step failed:`. Output of pnpm or the warning `the job summary could not be written` can follow it.

- **Settled:** the step printed a `Schema revision` line.
- **Unchanged:** the step failed before the command started, for example an error reading the parameter, so it has no result line; or the result line names a failure that leaves the schema as it was: a phase before the migrator (`connection failed`, `role check failed`, `lock failed`, `journal read failed`), `The session role is not certlab_migrator`, a journal guard message, `Another migration holds the lock`, or `migration failed with SQLSTATE` with a code outside class `08` (connection exception), class `57` (operator intervention) and `40003` (statement completion unknown).
- **Inconclusive:** anything else, because the batch may have committed: `migration failed with client error`, `journal read after migration failed`, `migration failed with SQLSTATE unknown` or with a code of class `08`, class `57` or `40003`, and a step with no result line after the command started because it was cancelled, timed out or lost its runner. A `Migration step: connection failed …` line, which the client prints when the connection drops at any point of the session, and the summary warning are not result lines: alone, they leave the run inconclusive.

When an inconclusive run has no later run with a `Schema revision` line, the schema is unknown. Do not report the older line; keep the schema unknown until the next authorized run prints a `Schema revision` line, as the inconclusive row of [Migration failure and resume](#migration-failure-and-resume) says. A run that did not reach the step (a dispatch without apply, a push run superseded at the first check) has no schema line.

#### Migration failure and resume

| Failed step or warning | Meaning | What to do |
|---|---|---|
| `Migrate the stage database`, journal guard (`two migrations with the timestamp`, `out of order`, `is not applied and is not newer`) | The database was not changed. A migration has a timestamp that the migrator would skip: two branches generated migrations in parallel, a migration was merged after a newer one was deployed, or the SQL of an applied migration changed | See [Fix a rejected timestamp](#fix-a-rejected-timestamp). Never edit `drizzle.__drizzle_migrations` |
| `Migrate the stage database`, `The session role is not certlab_migrator` | The parameter holds the URL of another role. Nothing was changed | The maintainer replaces the value of `/certlab/stage/database/migration-url` in the console with the direct URL of `certlab_migrator` ([Neon runbook](neon-stage-runbook.md#maintainer-procedure), step 3), then re-run while the commit is the tip, or dispatch from `main` |
| `Migrate the stage database`, `migration failed with SQLSTATE` with a code that [Schema revision](#schema-revision) classifies as unchanged | The batch rolled back. The code is unchanged | Fix the migration in a new pull request |
| `Migrate the stage database`, an inconclusive run ([Schema revision](#schema-revision)): `migration failed with client error`, `journal read after migration failed`, `migration failed with SQLSTATE unknown` or with a code of class `08`, class `57` or `40003`, or no `Migration step failed:` line after the command started | The connection was lost while the batch ran or committed, the batch committed and the read that follows failed, or the step stopped without a result, so the run printed no `Schema revision` line | Treat the schema as unknown. Re-run while the commit is the tip, or dispatch from `main`: the next step reads the journal under the lock and prints the `Schema revision` line, which settles it |
| `Migrate the stage database`, `grants.sql failed`, `verify-grants.sql failed` or `verify-grants.sql did not pass every check` | The migrations committed (the run printed its `Schema revision` line), the grants rolled back or a check is false. The code is unchanged | Fix `grants.sql`, `verify-grants.sql` or the cause in a pull request. Its run migrates nothing and runs both again before the apply |
| `Migrate the stage database`, `Another migration holds the lock` | Another session is migrating the database; only this workflow should. Nothing changed | Wait for it to end, then re-run while the commit is the tip, or dispatch from `main` |
| `Migrate the stage database`, an error reading the parameter, or a `Migration step failed:` line with `connection`, `role check`, `lock` or `journal read failed` (not `journal read after migration`). A `Migration step: connection failed` line alone is the inconclusive row ([Schema revision](#schema-revision)) | The step could not read the parameter or reach the database before the migration. Nothing changed | Check the parameter metadata with the read-only profile and the Neon status. Re-run while the commit is the tip, or dispatch from `main` |
| `Check again that the revision is still the tip of main`, warning `Migrated, not applied: superseded` | The schema is ahead of the live code, which still works because migrations are additive | The run of the newer commit migrates (no-op) and applies. If it has no run, dispatch from `main`: first without apply, then with apply and the digest |
| `Terraform apply` or `Smoke test` after a migration | The schema is ahead of the live code, or new schema and code are live | See [Diagnosis](#diagnosis). A later run migrates nothing and applies. Roll back the runtime code with [Roll back](#roll-back); the migration and its files stay on `main` |

Applying SQL by hand is not a substitute for the step: stage is migrated only by an authorized run of the pipeline, and the evidence is that run.

#### Fix a rejected timestamp

`db:generate` does not fix it: the snapshot of the rejected migration is already on `main` and matches the schema, so the generator finds nothing to write and the `when` stays. The guard gives the same message for a migration that never ran and for an applied migration whose SQL changed, and a repeated timestamp names two entries before the database is read. So first find out which entries already ran, then change only one that never ran:

1. **List the applied migrations.** Collect the `applied by this run` tags of every authorized run that migrated: the `Migration evidence` recorded in the issues and the `Schema revision` lines of the job summaries. Agents never read the database or the migrator credential for this.
2. **Classify the entry that the error names**, and each entry of a repeated timestamp:
   - listed as applied: its SQL, its `when` or its position changed after it ran. Restore its SQL file and its `when` from the `Revision` of the run that applied it, so the original pair is back. When the applied entries are out of order (`out of order` names an applied entry), also put each applied entry back at its position in the revision that applied it, renumbering `idx` in order, without changing the SQL or the `when` of any applied entry;
   - never listed, and every run since its merge is accounted for: it is pending;
   - anything else, for example a run that ended with `migration failed with client error` or `journal read after migration failed` and no later run settled it: the state is uncertain. A later run that applies nothing is not enough to classify the entry, and a run cannot settle it while the guard rejects the journal. Stop and change no timestamp, then classify it from the applied journal:
     1. The maintainer reads the applied journal, read-only, with the owner credential from the password manager in `psql` as in the [Neon runbook](neon-stage-runbook.md#maintainer-procedure): `SELECT created_at, hash FROM drizzle.__drizzle_migrations ORDER BY created_at;`.
     2. List the candidate revisions: the checkout and the `Revision` of every authorized run that reached the migration step since the entry first reached `main`. For each entry that the error names, take its pair at each candidate revision, both from that same revision: the `when` of its tag in `git show <revision>:apps/api/migrations/meta/_journal.json`, and the hash `git show <revision>:apps/api/migrations/<tag>.sql | shasum -a 256`.
     3. **Applied:** a row equals a pair of the entry, timestamp and hash together, and no other tag has that same pair at any candidate revision. That version ran: restore the SQL file and the `when` of that revision, so the original pair is back, and do not move the entry.
     4. **Pending:** no row equals any pair of the entry at any candidate revision, no row has the hash of any of its versions under any timestamp, and every timestamp that the entry has at a candidate revision is either free of rows or held by a row that is proven to belong to another migration: its pair equals the pair of exactly one other tag at a candidate revision. Only then has it never run.
     5. **Undetermined:** anything else, for example a row whose pair belongs to more than one tag, a row with the hash of one of its versions under another timestamp, or a row at one of its candidate timestamps whose origin is not proven (an applied migration whose tag was replaced and whose SQL changed, even only by a comment, leaves such a row). Keep the entry undetermined, leave every timestamp intact and do not open the fix. Record only the tags and the result of each comparison.
3. **Move only pending entries.** In `apps/api/migrations/meta/_journal.json`, move the pending entry together with every pending entry after it to the end of `entries`, in their original relative order, so a pending migration still runs after the ones it depends on. Give each moved entry a `when` newer than the newest applied migration and strictly greater than the `when` of the entry before it, for example the output of `date +%s000` for the first and one more millisecond for each next one, and renumber `idx` in order. Keep each `tag`, SQL file and snapshot. While you move pending entries, leave every applied entry as it is. `when` must stay a JSON integer: the step refuses a journal with any other value before it connects.
4. **Check.** Run `pnpm --filter @certlab/api db:check` and `pnpm test` with the database tests. `apps/api/test/stage-migration.test.ts` runs the order check of the guard on the committed journal, so a passing `pnpm test` confirms that the guard accepts the restored or moved journal. `apps/api/test/stage-migration.database.test.ts` covers this resume: a migration older than the newest applied one fails, and the same migration with a newer `when` at the end of the journal applies.
5. After the merge, the push run migrates the moved migration.

#### Migration evidence

The evidence of a migration is the authorized run itself. Nobody reads the migrator credential, and the agents keep the read-only profile, which cannot decrypt it. After a run that migrated, record in the issue only:

- the link of the run, its `Revision` and its event;
- the `Schema revision` line and the `applied by this run` tags;
- the `verify-grants.sql: <n> checks, 0 failed` line. For the first migration of the auth schema (LAB-52) it is `54 checks, 0 failed`.

When a run that may have applied the migration has no passed `verify-grants.sql`, the runtime privilege check of the [Neon runbook](neon-stage-runbook.md#evidence-to-record) closes in two parts. A run may have applied it when its step printed the line `Migrations applied by this run` with the tag, also without a `Schema revision` line after it, when it stopped in `grants.sql` or `verify-grants.sql`, or when it was inconclusive ([Schema revision](#schema-revision)).

1. **Verification:** the first later authorized run whose step printed a `Schema revision` line and passed `verify-grants.sql`, with the migration in its schema: the tag is in the journal of its `Revision`, at or before the entry of its `Schema revision`, because the guard fails a run while an older entry is pending. Take the pair of `when` and SQL hash of the migration at its `Revision`: the `when` of the tag in `git show <revision>:apps/api/migrations/meta/_journal.json` and `git show <revision>:apps/api/migrations/<tag>.sql | shasum -a 256`. Record its link, its `Revision`, its `Schema revision` line with its `applied by this run` tags, and its `verify-grants.sql` line.
2. **Application:** the run whose log proves that it applied that version: its `Migrations applied by this run` line lists the tag, and the pair at its `Revision` equals the pair of step 1. Look at every authorized run from the first one that may have applied the migration to the verification run, the runs in between included. When the verification run lists the tag itself, it proves both parts. Record the run of the application with its link, its `Revision` and that line. The other runs are context only.
3. **Not attributed:** when no run proves the application, for example because every candidate was inconclusive and printed no tags, record the verification and keep open the part of the check that needs the link of the application run.

This evidence of grants does not close the gate of LAB-64 ([What blocks exposure](auth-contract.md#what-blocks-exposure)), which still needs one run that applied a migration and passed both tip checks.

Never record the URL, the host, the endpoint ID, a password or the account ID.

### Smoke test

`scripts/smoke-stage-api.sh` calls `GET /health` on the URL read from `terraform output -raw api_url`, which the step masks with `add-mask` first. It passes only on status 200, a body that is exactly one JSON document equal to `{"status":"ok"}`, and an `X-Request-ID` header. A failed attempt is retried 6 times in total, waiting 5, 10, 20, 30 and 30 seconds, then the step fails. Each failed attempt prints only its reason (`no response`, `status <code>`, `unexpected body`, `missing or invalid X-Request-ID`), never the URL or the body. A passing attempt prints the request id. The smoke test makes one `GET` per attempt and needs no AWS access. `scripts/test-smoke-stage-api.sh` tests the script offline against a local server, including every failure, so the failure cases are exercised without touching stage; the `Terraform` CI job runs it.

### Diagnosis

Open the failed run and read the first failed step. Before the apply, nothing changed in AWS; from the migration on, the stage database may have.

| Failed step | Meaning | What to do |
|---|---|---|
| Build the Lambda zip | The code or the lock file does not build. | Fix it in a pull request. |
| Assume the CI role | The trust, the environment or its secrets do not match. | See [github-oidc-runbook.md](github-oidc-runbook.md). |
| Terraform init or plan | Backend access, a provider error or AWS denied a read. | Read the redacted log. If a lock is left behind, follow the Recovery section of [infra/README.md](../infra/README.md#recovery). |
| Plan guard | The plan has a blocked change. The step lists each address and its actions. On a manual apply, the plan may also differ from the reviewed one. | `delete` or a replace: [Delete and recreate a resource](#delete-and-recreate-a-resource). `forget` on a push: [Forget a resource](#forget-a-resource). A change of a console-managed IAM resource: fix the console or the code ([Drift](#failure-drift-and-rollback-limits)). An invalid plan: read the plan log. `differs from the reviewed plan` or a missing key: see [Reviewed plan digest](#reviewed-plan-digest). |
| Check that the revision is still the tip of main, warning `Not migrated or applied: superseded` | A push run whose commit is no longer the tip of `main`. The run passes and nothing was migrated or applied. | Confirm that the run of the newer commit in the summary deployed it (its apply and smoke test passed). If it has no run, for example after `[skip ci]`, dispatch from `main`. |
| Check that the revision is still the tip of main, or Check again, failed | On any event, the tip of `main` could not be read; or a manual dispatch whose commit is no longer the tip. Nothing was applied; after the second check, the migration may have run. | Read the step log. Dispatch again from `main`, first without apply. |
| Migrate the stage database, or Check again warning `Migrated, not applied: superseded` | A journal guard, the migration, the grants or a check failed, or the schema is ahead of the live code. | See [Migration failure and resume](#migration-failure-and-resume). |
| Terraform apply | AWS denied a change or the apply stopped midway. Some resources may already have changed. | Read the redacted log and check the state lock. `AccessDenied` on a tag or on the retention: see [Failure, drift and rollback limits](#failure-drift-and-rollback-limits). A resource left `tainted`: the next plan replaces it and the guard blocks it, so delete and recreate it. |
| Check the log redaction | The API id or an `execute-api` host is in the log. | Open the run in GitHub and choose **Delete all logs**, then open a follow-up issue for the filter (see [Stage URL](#stage-url-before-and-after-the-domain)). |
| Smoke test | The apply finished, but stage does not answer the contract. Stage now runs the revision of this run. | `no response` or `status 5xx`: read the function logs with the read-only profile (see [Correlate a call](#correlate-a-call-in-cloudwatch-logs)). `status 404`: check the route and the stage. `unexpected body` or a missing header: a contract regression. In each case, roll back if the previous revision answered. |

### Roll back

1. Open a pull request on the current `main` that undoes only the runtime change of the merge that broke stage: what the merge changed in the Lambda code (`apps/api/src` and the `packages` it bundles) and in the tests of that code. Undo the change of the merge, not the whole file, so later changes to the same files stay. It goes through the same checks and the Code Owner approval. Everything else stays on `main`:
   - the migration history: an applied migration stays in the database, so `apps/api/migrations` (SQL files, snapshots and journal entries) stays, with what its checks and tests use: `apps/api/src/auth/schema.ts`, `apps/api/db/roles`, the migration step in `apps/api/src/db`, and the migration tests with their helpers and fixtures. A later `db:generate` then starts from the applied schema;
   - the controls of the deploy: `.github/workflows`, `scripts` and `infra`.

   If undoing the runtime change needs a change in one of the files that stay, fix forward in a pull request instead. Before you open the pull request, read its whole diff, renames and resolved conflicts included: it must hold only the runtime change. `pnpm --filter @certlab/api db:check` and `pnpm test` with the database tests, the migration tests included, must pass.
2. After the merge, the push run builds the current `main` with the runtime change undone. The plan shows an in-place update of the function and the guard passes.
3. The smoke test must pass. The job summary shows the revision now live.

The limits of this rollback (in-place changes only, no emergency shutdown) are in [Failure, drift and rollback limits](#failure-drift-and-rollback-limits). A rollback that would replace a resource follows [Delete and recreate a resource](#delete-and-recreate-a-resource).

### Delete and recreate a resource

A change that forces a replacement, a `tainted` resource or a revert of such a change can only reach stage this way, because the CI role cannot delete. The maintainer does the deletion in the console; agents never change AWS.

1. The run of the merge fails at `Plan guard`, and nothing is applied. Read the blocked addresses in its output and the full plan in the log.
2. Hold merges to `main` and manual dispatches until step 5 ends. Then wait until every `Stage Terraform` run is completed, including runs that are `pending` in the concurrency group, `queued` or `waiting`: a run that has not started yet could plan and apply right after the deletion, and recreate the resource before the review. This command reads every page of runs, so an old re-run is not missed, and prints the id and status of each run that is not completed. Continue only when it succeeds and prints nothing; on an error, check again. It has no pipe, so it works the same in bash and fish:

   ```sh
   gh api --method GET --paginate \
     'repos/jlucasgaspar/certlab-monorepo/actions/workflows/stage-terraform.yml/runs?per_page=100' \
     --jq '.workflow_runs[] | select(.status != "completed") | "\(.id) \(.status)"'
   ```
3. The maintainer signs in to `certlab-stage` with the `certlab-stage-read-write` permission set and deletes, in the console, each blocked resource and each dependent resource that the plan replaces with it (for example the `aws_lambda_permission`, whose `source_arn` contains the HTTP API `execution_arn`). The federation resources and the execution role follow their own procedures in [github-oidc-runbook.md](github-oidc-runbook.md) and the [execution role section](#execution-role-and-bootstrap), never this one. Stage may stop answering until step 5.
4. Dispatch `Stage Terraform` with `apply` unchecked. Review the plan: it creates the deleted resources, has no other change you cannot explain, shows `0 to destroy`, and the guard passes. Copy its plan digest.
5. Dispatch with `apply` checked and that digest in `plan_digest`. The run applies only if its plan has the same digest ([Reviewed plan digest](#reviewed-plan-digest)). The smoke test must pass, except when the custom domain was recreated: its DNS changes after the apply, so follow the domain-recreated sequence of [Replace the certificate](#replace-the-certificate).

### Forget a resource

`forget` removes a resource from the state and leaves it in AWS (a `removed` block with `destroy = false`). It is allowed only on manual dispatch, with the plan reviewed first:

1. A pull request adds the `removed` block, as in [rollback and removal](github-oidc-runbook.md#rollback-and-removal), and is reviewed and merged.
2. The push run of that merge fails at `Plan guard` with `forget is allowed only on manual dispatch`. This is expected, and nothing is applied. Hold other merges to `main` until step 4 ends: each of their runs would fail the same way. Before step 3, wait until every `Stage Terraform` run is completed (the command in step 2 of [Delete and recreate a resource](#delete-and-recreate-a-resource) succeeds and prints nothing).
3. Dispatch `Stage Terraform` with `apply` unchecked. Review the plan: only the expected `forget` changes, `0 to destroy` and nothing else you cannot explain. Copy its plan digest.
4. Dispatch with `apply` checked and that digest in `plan_digest`. The run applies only if its plan has the same digest ([Reviewed plan digest](#reviewed-plan-digest)).

### Correlate a call in CloudWatch Logs

The smoke test prints the `X-Request-ID` of the passing call. The application logs the same value as `requestId` in its pino line. Find it with the read-only profile, in bash (from fish, run `bash` first and `exit` at the end):

```sh
export AWS_PROFILE=certlab-stage-read AWS_REGION=us-east-1
REQUEST_ID='<request id printed by the smoke test>'
aws logs filter-log-events --log-group-name /aws/lambda/stage-certlab-api \
  --start-time "$(( ($(date +%s) - 3600) * 1000 ))" \
  --filter-pattern "\"${REQUEST_ID}\"" \
  --query 'events[].message' --output text |
  jq -c '{requestId, method, route, status}'
```

Expect one line with the same `requestId`, `GET`, `/health` and `200`. Adjust `--start-time` for an older run (the retention is 7 days). As sanitized evidence, record only that line and the date: never the URL, the API id or the account ID.

## Failure, drift and rollback limits

- **Failure in the middle of an apply.** A resource that Terraform created but could not finish is left `tainted` in the state, and the next plan proposes a replacement. The deletion guard blocks it and the CI role could not execute it. The way out is that the maintainer deletes the resource in the console, and also each dependent resource that the plan replaces with it, such as the `aws_lambda_permission` whose `source_arn` contains the HTTP API `execution_arn`. The next plan creates them again.
- **Reverting the whole deployment is not an emergency shutdown.** A public endpoint, the invoke permission and the widened CI policy exist. A rollback of the code ([Roll back](#roll-back)) does not remove those AWS resources and does not restore the old CI policy, because the CI role cannot delete and the policy is applied in the console. Stopping the API means the maintainer decides and acts. First stop new deploys: disable the workflow in GitHub, then wait for every running and pending `Stage Terraform` run to finish (the concurrency group serializes runs, not console changes, disabling does not cancel a run that already started, and a later dispatch would create the resources again). Then, for example, delete the resources in the console, then remove them from the state with a reviewed `removed` block, and restore the previous CI policy in the console.
- **Revert of a change that forces replacement.** The same applies to a rollback that would make Terraform replace a resource: the guard blocks it. [Roll back](#roll-back) works only for in-place changes (code, memory, timeout, throttling, tags). For a change that forces replacement, follow [Delete and recreate a resource](#delete-and-recreate-a-resource).
- **Removing a setting that needs a delete action.** The CI role has no `logs:DeleteRetentionPolicy`, so removing the retention of the log group would be an in-place update that fails with `AccessDenied`, the same case as the tag below. The guard does not catch it either.
- **Tag removal on API Gateway.** Removing a tag from an API Gateway resource appears in the plan as an in-place update (`["update"]`), not as a delete, so the deletion guard does not catch it. The apply would fail with `AccessDenied`, because the CI role has no `apigateway:DELETE`, and that permission is not granted, not even limited to `/tags/*`. When a plan removes a tag from an API Gateway resource, the maintainer removes that tag in the console before the apply, and the next plan shows no change for it. The automatic apply does not pause, so the tag must be removed in the console before the merge of the pull request that removes it from the code. Between the console removal and that merge, no other merge enters `main`, because the code still declares the tag and an unrelated pipeline run would plan it as an update and add it back. A plan that puts the tag back is the same situation, not drift: remove the tag in the console again before the apply. The drift rule below does not cover API Gateway tags.
- **Drift.** A plan that proposes an update to the federation resources or to the execution role means the console and the code differ. Do not apply it. Fix one of them and plan again. The CI role has no permission to correct them. The [deletion guard](#deletion-guard) fails such a plan before the apply.
- **Redaction filter failure.** `plan` and `apply` run through the redaction filter (see [Stage URL](#stage-url-before-and-after-the-domain)). If the filter dies, Terraform gets `SIGPIPE` and stops. A failed Terraform step whose log ends abruptly therefore means checking the state lock first (see the Recovery section of [infra/README.md](../infra/README.md#recovery)), then the log.
- **State lock.** A run that dies leaves the native lock file; the concurrency group and the S3 lock prevent overlap, and a stuck lock is handled as described in the Recovery section of [infra/README.md](../infra/README.md#recovery).

## Read-only evidence

Run these checks to verify or diagnose stage, with the read-only profile, and paste into the issue only sanitized output: never the account ID, the API ID or the `execute-api` URL. The `API_ID`, `API_URL`, `EXEC_URL` and `START` variables stay in the shell. Use a private shell and do not enable `set -x`.

```sh
export AWS_PROFILE=certlab-stage-read AWS_REGION=us-east-1
API_ID="$(aws apigatewayv2 get-apis --query "Items[?Name=='stage-certlab-api'].ApiId | [0]" --output text)"
# The API answers only on its domain. EXEC_URL is the disabled default endpoint.
API_URL=https://api.stage.certlab.app
EXEC_URL="$(aws apigatewayv2 get-api --api-id "$API_ID" --query ApiEndpoint --output text)"
```

The default endpoint is disabled. The check below fails unless the API reports `DisableExecuteApiEndpoint` as `True`, `EXEC_URL` is an `execute-api` HTTPS URL (the CLI prints `None` for a missing field), and the probe gets an HTTP answer of `404`. A disabled default endpoint of an HTTP API answers `404 Not Found` (REST APIs answer `403`), per [AWS re:Post](https://repost.aws/knowledge-center/api-gateway-disable-endpoint), and stage answers `404`. The `True` flag tells this `404` apart from a missing route. A transport error or any other code, `200` above all, fails the check. It prints neither the URL nor the API ID:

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

Routes, integration and throttling. Expect the only route `GET /health`, payload `2.0`, `AutoDeploy` true, rate 5 and burst 10:

```sh
aws apigatewayv2 get-routes --api-id "$API_ID" --query 'Items[].RouteKey'
aws apigatewayv2 get-integrations --api-id "$API_ID" --query 'Items[].{type:IntegrationType,payload:PayloadFormatVersion}'
aws apigatewayv2 get-stage --api-id "$API_ID" --stage-name '$default' \
  --query '{autoDeploy:AutoDeploy,rate:DefaultRouteSettings.ThrottlingRateLimit,burst:DefaultRouteSettings.ThrottlingBurstLimit}'
```

Function. Expect `nodejs26.x`, `arm64`, 256, 10, `Text`, the log group `/aws/lambda/stage-certlab-api`, no reserved concurrency (the output is exactly `{}`) and an invoke policy limited to `GET /health`:

```sh
aws lambda get-function-configuration --function-name stage-certlab-api \
  --query '{runtime:Runtime,arch:Architectures,memory:MemorySize,timeout:Timeout,logFormat:LoggingConfig.LogFormat,logGroup:LoggingConfig.LogGroup}'
aws lambda get-function-concurrency --function-name stage-certlab-api
aws lambda get-policy --function-name stage-certlab-api --query Policy --output text \
  | sed -E 's/[0-9]{12}/<account-id>/g; s/execute-api:([a-z0-9-]+):<account-id>:[a-z0-9]+/execute-api:\1:<account-id>:<api-id>/g'
```

Role and retention. Expect the trust to `lambda.amazonaws.com`, the four tags, only `logs:CreateLogStream` and `logs:PutLogEvents` and retention 7:

```sh
aws iam get-role --role-name stage-certlab-api \
  --query 'Role.{path:Path,description:Description,session:MaxSessionDuration,trust:AssumeRolePolicyDocument,tags:Tags}'
aws iam get-role-policy --role-name stage-certlab-api --policy-name stage-certlab-api --query PolicyDocument \
  | sed -E 's/[0-9]{12}/<account-id>/g'
aws logs describe-log-groups --log-group-name-prefix /aws/lambda/stage-certlab-api \
  --query 'logGroups[].{name:logGroupName,retentionDays:retentionInDays}'
```

The API Gateway 404 without a Lambda invocation. Two things make a log check unreliable, and the procedure handles both. First, Lambda logs can take 5 to 10 minutes to be delivered, and the log of one execution environment can arrive before the log of another, so a control that has arrived does not prove that an earlier call has been delivered: the procedure waits the full 10 minutes after the control before it counts. Second, other traffic would add invocations: the procedure uses a unique `X-Request-ID` marker (the API keeps a valid incoming one, and its request log line carries the request ID), so each call is identified by its own marker, and it also assumes that stage has no other traffic during the check. The counts use `--output json`, which applies the query across all pages of the result; with `--output text`, each page prints its own count. If either assumption fails, or the control marker never shows up, the result is **inconclusive**: repeat it or use the `Invocations` metric.

```sh
LOG_GROUP=/aws/lambda/stage-certlab-api
MARK="probe-$(date +%s)"
T1="$(($(date +%s) * 1000))"
curl -s -H "X-Request-ID: ${MARK}-nope" -w '\nunknown path: %{http_code}\n' "$API_URL/nope" 2>/dev/null    # body {"message":"Not Found"}, status 404
sleep 10
T2="$(($(date +%s) * 1000))"
curl -s -H "X-Request-ID: ${MARK}-ctl" -o /dev/null -w 'control GET /health: %{http_code}\n' "$API_URL/health" 2>/dev/null

# Wait for the control marker, then the full delivery window.
for i in $(seq 1 60); do
  seen="$(aws logs filter-log-events --log-group-name "$LOG_GROUP" --start-time "$T2" \
    --filter-pattern "\"${MARK}-ctl\"" --query 'length(events)' --output json)"
  [ "$seen" -ge 1 ] && break
  sleep 10
done
echo "control marker lines: $seen"                                      # must be 1 or more, otherwise inconclusive
sleep 600

# The unknown path left no line with its marker, and no invocation report in its interval.
aws logs filter-log-events --log-group-name "$LOG_GROUP" --start-time "$T1" \
  --filter-pattern "\"${MARK}-nope\"" --query 'length(events)' --output json  # expect 0
aws logs filter-log-events --log-group-name "$LOG_GROUP" --start-time "$T1" --end-time "$T2" \
  --filter-pattern '"REPORT"' --query 'length(events)' --output json          # expect 0
```

`curl -S` (or `-sS`) prints the URL in its error messages, for example `Could not resolve host`, so these commands use `-s` and send curl's own errors to `/dev/null`. If a call returns nothing, check the status code with `-w` before anything else, and never paste a raw curl error.

Last, the health check, after the log checks so that its invocation is not counted in them. Expect `HTTP/2 200`, an `X-Request-ID` header and the body `{"status":"ok"}`:

```sh
curl -s -i "$API_URL/health" 2>/dev/null
```

As an alternative, compare the `Invocations` metric of the function (`aws cloudwatch get-metric-statistics --namespace AWS/Lambda --metric-name Invocations --dimensions Name=FunctionName,Value=stage-certlab-api` over the period); it can lag by a few minutes. If the read-only profile lacks a `logs:` or `cloudwatch:` read action for these calls, record that and use the console instead.

## HTTP contract

The contract for the HTTP behaviour of 1.3 is delivered by LAB-31 and LAB-32. This page records what stage must respect.

- **LAB-31** delivers `GET /health` with English documentation, shared Zod schemas, an OpenAPI document generated from the route, a local Swagger UI, the application 404 envelope and the contract tests. The stage exposure stays limited to `GET /health` (see [routes](#logs-throttling-and-routes)). The 404 of any other path in stage comes from API Gateway, not from the application.
- `GET /health` is the liveness check and sits outside the `/v1` business routes of [design.md §4.4](design.md#44-api-style). LAB-31 defines it.
- **LAB-32** delivers request correlation with pino logs and the sanitized 500 response.
- **Error envelope.** Application-generated errors follow [design.md §4.4](design.md#44-api-style): `{ error: { code, message, details? } }`.
- **Language.** The client negotiates `en` or `pt-BR` with `Accept-Language` ([RFC 9110](https://www.rfc-editor.org/rfc/rfc9110.html#name-accept-language)). The response states the delivered language in `Content-Language`. The fallback is `en`.
- **Fields.** `code` is stable and language independent. `message` is localized. A client branches on `code`, never on `message`.
- **Evidence.** The local contract tests are `apps/api/test/app.test.ts`, `openapi.test.ts`, `lambda.test.ts` and `request-logging.test.ts`. The stage evidence, including the API Gateway 404 on the domain without a Lambda invocation, is recorded in the phase 1.3 wrap-up (LAB-35).

## Error alarms

Phase 1.4 adds the CloudWatch error alarms of the stage API (LAB-50), deferred from 1.3 by the maintainer on 2026-12-03. They are signals to inspect in the CloudWatch console during tests and investigations, with no actions: the maintainer kept notifications out of the MVP on 2026-12-16. The results of the tests and of the smoke decide whether a rollout is validated, not the alarms ([auth-contract.md](auth-contract.md#what-blocks-exposure)).

The code is `infra/envs/stage/alarms.tf`, the CI permissions are in [github-oidc-runbook.md](github-oidc-runbook.md#phase-14-alarm-permissions), `infra/envs/stage/tests/alarms.tftest.hcl` checks offline that the names stay inside that scope and that no alarm has an action, and `scripts/test-stage-ci-policy.sh` checks the rendered CI policy. Access logs are out of scope (see [Access logs](#access-logs-deferred-to-phase-3)), and so are the production alarms and dashboards.

### Signals and thresholds

Every alarm evaluates one 5-minute period with one datapoint and treats missing data as not breaching (no traffic is not a failure). A change of state is recorded in the alarm history and starts no action.

| Alarm | Metric | Statistic and threshold | What it catches |
|---|---|---|---|
| `stage-certlab-api-lambda-errors` | `AWS/Lambda` `Errors`, `FunctionName` = `stage-certlab-api` | Sum ≥ 1 | Invocations that fail: a timeout (10 s), a runtime crash or an unhandled rejection. An error that the Hono handler turns into a `500` is a successful invocation and does not count here. |
| `stage-certlab-api-http-5xx` | `AWS/ApiGateway` `5xx`, `ApiId` of the HTTP API and `Stage` = `$default` | Sum ≥ 1 | The 5xx responses that API Gateway counts in its `5xx` metric: the application `500` envelope, and the API Gateway 5xx when the integration fails or times out. API Gateway can leave some of its own internal 5xx out of the metric, so a quiet alarm does not prove that no 5xx was returned. |
| `stage-certlab-api-lambda-duration` | `AWS/Lambda` `Duration`, same function | Maximum ≥ 8000 ms | The slowest invocation reached 80% of the 10 s timeout, before it times out. |
| `stage-certlab-api-lambda-throttles` | `AWS/Lambda` `Throttles`, same function | Sum ≥ 1 | Lambda throttling. The function has no reserved concurrency, so this means the account concurrency limit. The `429` of the API Gateway throttling (rate 5, burst 10) is not an error alarm. |

One failure can trigger more than one alarm: a timeout counts in `Errors`, in `Duration` and, through the API Gateway 5xx, in `http-5xx`. Read the alarms together, then correlate with the logs ([Correlate a call](#correlate-a-call-in-cloudwatch-logs), and the `REPORT` lines for an invocation without a pino line).

Four standard-resolution alarms cost USD 0.10 each per month, USD 0.40 in total, and the CloudWatch free tier covers 10 alarms.

### Maintainer steps

The CI role cannot change its own policy ([Permission boundary](github-oidc-runbook.md#permission-boundary)), and every merge to `main` applies at once ([Triggers](#triggers)). So the console policy and the merge must be close together. No plan of this change can run before the merge: a dispatch runs `main`, which still lacks the new policy, so after the console change it stops at the deletion guard on the policy drift. The plan to review is the one of the push run of the merge, which the guard checks before its apply, together with the offline tests of the pull request:

| When | Who | Step | Expected result |
|---|---|---|---|
| Before the merge | Maintainer | Wait until no `Stage Terraform` run is pending (the command in step 2 of [Delete and recreate a resource](#delete-and-recreate-a-resource) prints nothing), and hold other merges to `main` until the merge below. | Between the console change and this merge, the push run of any other merge plans an update of `module.github_oidc.aws_iam_role_policy.ci`, and the [deletion guard](#deletion-guard) fails it before the apply. Nothing breaks, but that merge is not deployed until the next run. |
| Before the merge | Maintainer | On the head commit of the pull request, render the CI policy and replace it in the console, then [verify it](github-oidc-runbook.md#verify-the-policy-in-the-console) ([Apply a policy change in the console](github-oidc-runbook.md#apply-a-policy-change-in-the-console-administrator)). | `IAM policies are equivalent` twice, and the role policies line. |
| Merge | Maintainer | Approve and merge the pull request. | The push run plans `4 to add, 0 to change, 0 to destroy` (the four alarms), the guard passes, the apply creates them and the smoke test passes. |
| After the merge | Agent, read-only | Run the [alarm checks](#alarm-checks) below and record the sanitized result in the issue. | Four alarms with the documented metric, statistic, threshold and period, no action in any state, each in `OK` or `INSUFFICIENT_DATA`, and the next dispatch without apply plans no change. |

If the apply of the merge fails with `AccessDenied`, follow the rule for [read actions discovered later](github-oidc-runbook.md#phase-13-permission-matrix): stop, and open a pull request with that one action.

### Alarm checks

Read-only, in bash, with the profile of [Correlate a call](#correlate-a-call-in-cloudwatch-logs). The query prints no ARN and no dimension, so neither the account ID nor the private API id appears. Record in the issue only these values and the date.

```sh
export AWS_PROFILE=certlab-stage-read AWS_REGION=us-east-1
aws cloudwatch describe-alarms --profile certlab-stage-read --alarm-name-prefix stage-certlab-api- \
  --query 'MetricAlarms[].{name: AlarmName, state: StateValue, namespace: Namespace, metric: MetricName,
    statistic: Statistic, threshold: Threshold, period: Period, missing: TreatMissingData,
    actions: length(AlarmActions), ok: length(OKActions), insufficient: length(InsufficientDataActions)}' \
  --output json
# Only the state changes, never an action, for one alarm.
aws cloudwatch describe-alarm-history --profile certlab-stage-read \
  --alarm-name stage-certlab-api-http-5xx --max-items 10 \
  --query 'AlarmHistoryItems[].[Timestamp, HistoryItemType, HistorySummary]' --output text
```

Expect the four alarms of the [table](#signals-and-thresholds) with `actions`, `ok` and `insufficient` equal to 0, and a history with configuration and state changes only.

### Change or remove

- **Change a threshold or a period.** A pull request that edits `alarms.tf`: an in-place update through `PutMetricAlarm`, applied by the push run. In the same change, update the fixed values that `infra/envs/stage/tests/alarms.tftest.hcl` asserts (the duration `threshold == 8000` and the `period == 300` of every alarm), or the `Terraform` CI check fails.
- **Add an action.** The CI role cannot ([No alarm actions](github-oidc-runbook.md#phase-14-alarm-permissions)). Notifications need their own decision and a change of the CI policy.
- **Remove an alarm.** The CI role has no `cloudwatch:DeleteAlarms`, and the guard blocks a plan that destroys it. First follow [Forget one alarm](#forget-one-alarm): the alarm leaves the state and stays in AWS. To also delete it from AWS, after that apply the maintainer deletes the unmanaged alarm in the console with the `certlab-stage-read-write` permission set (agents never change AWS); Terraform no longer manages it, so no run recreates it. A `git revert` of LAB-50 alone also fails at the guard. Keep the CI policy as it is while any alarm remains: the others still need it.

#### Forget one alarm

The four alarms are instances of one `for_each` resource, and a `removed` block cannot name an instance key (Terraform fails with `Resource instance keys not allowed`). To forget one alarm, for example `lambda-duration`, while the other three stay managed, one reviewed pull request moves that instance to a resource of its own and forgets that resource in the same change:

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

   In the same change, drop each assert in `infra/envs/stage/tests/alarms.tftest.hcl` that names the forgotten key (for `lambda-duration`, the `threshold == 8000` assert) and keep the asserts over `values(aws_cloudwatch_metric_alarm.api)`, so the `Terraform` CI check still covers the other three alarms. Otherwise `terraform test` fails with `Invalid index`.

2. Then follow steps 2 to 4 of [Forget a resource](#forget-a-resource). The reviewed plan shows `aws_cloudwatch_metric_alarm.forgotten_lambda_duration` as `forget`, moved from `aws_cloudwatch_metric_alarm.api["lambda-duration"]`, the other three alarms with no change, and `0 to destroy`. The alarm stays in AWS, and the CI policy does not change.
3. A later pull request may drop the two blocks once every state that held the alarm has applied them.
- **Stop managing all four alarms.** After they are deleted or forgotten, remove only the three LAB-50 statements (`ReadApiAlarms`, `WriteApiAlarms`, `TagApiAlarms`) in a reviewed pull request based on the current `main`. In the same change, set the expected statements in `scripts/test-stage-ci-policy.sh` to an empty object (`{}`) and keep its other checks, so the `Terraform` CI check passes and still fails on any SNS or CloudWatch action, `NotAction` or `NotResource` in an Allow statement. Then apply it in the order console, then merge ([Apply a policy change in the console](github-oidc-runbook.md#apply-a-policy-change-in-the-console-administrator)). Never restore an older policy document: it would drop the permissions added since and drift from `main`.

## Access logs deferred to phase 3

API Gateway access logs are not part of 1.3 or 1.4. The maintainer decided on 2026-12-16 to add them in phase 3, together with the production alarms. Stage keeps no access logs: each request that the application completes leaves its pino line. A request that API Gateway answers without invoking the Lambda, such as the 404 of an unknown path, leaves no line, and an invocation that times out (10 s) or crashes the runtime before the response can lack it (an error thrown by a handler still logs its `500` line); read the Lambda `REPORT` line and the `Invocations` and `Errors` metrics for those. The [error alarms](#error-alarms) show a timeout or a crash, but they do not replace the missing line.

## Rules preserved from the existing pipeline

These rules were already recorded in the OIDC runbook and remain in force for the phase 1.3 pipeline.

- **Pull requests** run only the checks in [ci.md](ci.md), including `scripts/validate-terraform.sh`, with no AWS credentials and no `environment: stage`.
- **After a merge to `main`** one workflow, in the `stage` environment, runs in order: build, OIDC role assumption, `terraform plan -out=tfplan`, the deletion guard, the tip check, the [migration](#migrations) (phase 1.4), the tip check again, `terraform apply tfplan` (the same saved plan, never a fresh apply), then a smoke test of the deployed stage.
- **Mutual exclusion.** Every workflow that writes stage state uses the concurrency group `stage-terraform` with `cancel-in-progress: false`, so applies never overlap and none is cancelled midway. `Stage Terraform` also sets `queue: max`, so no waiting run is replaced (see [Triggers](#triggers)). The native S3 lock file is the second barrier.
- **Plan retention.** The plan file stays on the runner. It is never uploaded as an artifact, because it can hold sensitive values.
- **Identity.** The role is assumed only by a job with `environment: stage` on `main`, and the CI role cannot change its own trust or permissions.
- Importing other manual resources and widening the CI role follow their own issue, with the plan reviewed first.
