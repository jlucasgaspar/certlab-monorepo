# Stage API deploy contract (phase 1.3)

This is the single source of the contract for the first deployment of the API to stage: how it is built, provisioned, operated and recovered, and who does what. It records the decisions of the maintainer of 2026-12-03 (LAB-30), including three taken on the issue itself: the reviewed versus applied plan, the first apply without the automatic deletion guard, and the `"forget"` rule. It is documentation only: the Terraform code, the build script, the workflows and the API belong to the issues listed in [Issue map](#issue-map).

Related pages: the CI identity, its trust policy and the IAM permission matrix are in [github-oidc-runbook.md](github-oidc-runbook.md#expanding-the-permissions); the pull request checks are in [ci.md](ci.md); naming, tags and private identifiers are in [stage-bootstrap.md](stage-bootstrap.md); the decisions behind this page are [ADR-0003](adr/0003-backend-typescript-hono.md) and [ADR-0006](adr/0006-infrastructure-aws-terraform.md).

The repository is public. This page uses placeholders such as `<account-id>`. Never replace them in the repository, in an issue or in a pull request. The domain `certlab.app` is public and is written out ([design.md, Domain](design.md#61-domain)).

## Summary of decisions

| Topic | Decision |
|---|---|
| Runtime | AWS Lambda managed runtime `nodejs26.x`, architecture `arm64`. |
| Build target and development | esbuild target `node26`; Node.js 26 for development (`.nvmrc`). |
| Artifact | One ESM bundle and a deterministic zip, referenced by Terraform with `filename` and `source_code_hash`. No `archive` provider, artifact bucket or `update-function-code`. |
| Rollback | `git revert` on `main`, then the pipeline deploys again. No published versions or aliases in 1.3. |
| Execution role | `stage-certlab-api`, created by the maintainer in the console, adopted by Terraform with `import`. CI only reads it and passes it. |
| Deletion | The CI role has no delete action. From LAB-34 on, a plan with `delete` is blocked before any apply, also on manual dispatch, and a plan with `forget` is blocked on the push to `main`. The first deploy, in LAB-33, is the accepted exception: the maintainer checks `0 to destroy`. |
| Logs | Log group `/aws/lambda/stage-certlab-api` created by Terraform before the function, 7-day retention. Lambda log format `Text`, with pino writing JSON to stdout. |
| Throttling | Rate 5 requests/s and burst 10 on the `$default` stage. No reserved concurrency. |
| Routes | Only `GET /health`. No catch-all `$default` route. |
| Domain | `certlab.app`, bought in LAB-36, with all DNS on Cloudflare. LAB-37 wires `api.stage.certlab.app`, one pull request per step ([Domain sequence](#domain-sequence)), and the default `execute-api` endpoint is disabled. |
| Alarms | CloudWatch error alarms move to phase 1.4. |

## Runtime, architecture and build target

- **Lambda runtime:** `nodejs26.x` (Amazon Linux 2023), architecture `arm64`.
- **Build target:** esbuild `node26`.
- **Development:** Node.js 26, pinned by `.nvmrc`; `engines` in the root `package.json` requires `>=26`.

Official references, read on 2026-12-03:

- [Lambda runtimes](https://docs.aws.amazon.com/lambda/latest/dg/lambda-runtimes.html) lists Node.js 26 as `nodejs26.x` on Amazon Linux 2023 with a deprecation date of Apr 30, 2029 (block function create Jun 1, 2029; block function update Jul 1, 2029). The same page states that all supported Lambda runtimes support both `x86_64` and `arm64`.
- [Building Lambda functions with Node.js](https://docs.aws.amazon.com/lambda/latest/dg/lambda-nodejs.html) lists the same row for `nodejs26.x`.
- The first page also lists "Node.js 26 - November 2026" under upcoming runtime launches, which contradicts the supported table on the same page. The two statements were not reconciled. Acceptance of `nodejs26.x` by the stage account was **not verified**.

LAB-33 verifies this in practice: Terraform must accept `nodejs26.x` (the pinned AWS provider validates the value), and the first apply in `us-east-1` must create the function with it. Two cases are decided:

- **The Terraform AWS provider rejects `nodejs26.x`.** LAB-33 updates the provider, updates the lock file for the CI and development platforms, and repeats `terraform validate` and `terraform plan`. There is no runtime fallback in this case.
- **Only if the AWS Lambda service rejects `nodejs26.x` when it creates the function in `us-east-1`**, LAB-33 uses `nodejs24.x` (Amazon Linux 2023, deprecation Apr 30, 2028) with build target `node24`. Development stays on Node.js 26 and uses only APIs that Node.js 24 also provides. The divergence is recorded in `docs/design.md`, and this page is updated in the same pull request.

## Fallback to `nodejs24.x`

Use this only if the AWS Lambda service rejects `nodejs26.x` when the first apply creates the function in `us-east-1`. Do not apply it in advance, and do not use it when only the Terraform provider rejects the runtime (that case updates the provider, see above). If it happens, the failed apply creates nothing for the function (the log group, API and the other resources created before it stay and the next plan continues from there), and the fallback is one pull request:

1. In `infra/envs/stage/api.tf`, change `runtime` to `nodejs24.x`.
2. In `apps/api/scripts/package-lambda.mjs`, change `target` to `node24`.
3. Record the divergence in `docs/design.md`, update this page (summary table and the Runtime section), and register the AWS error message, the date and the request ID as sanitized evidence.
4. Repeat `scripts/validate-terraform.sh`, the build and the determinism check, then run the [first deploy sequence](#first-deploy-sequence) again from step 4, with these expectations instead of the ones in step 4: the function shows `runtime = "nodejs24.x"`; the counts depend on what the failed apply left behind, so every resource that the failed run already created (and that is in the state) must show no change instead of an add, and the two role imports no longer appear if they were already imported; `0 to destroy` still holds. Read the failed run log and the state first, and apply only a plan whose every difference you can explain. Development stays on Node.js 26, and the code uses only APIs that Node.js 24 also has.

## Artifact, change detection and rollback

**Build.** A script of the API workspace bundles the Lambda entry point into one ESM file with esbuild and writes a zip. The zip is deterministic: the entries are sorted, and timestamps, permissions and ownership are fixed. The script runs in the same workflow run as the plan, before it, on the runner. LAB-33 adds the build step to the manual `Stage Terraform` dispatch, before the plan, so the first deploy has the artifact. LAB-34 carries that same step to the automatic deploy. The zip is a build output, never committed and never uploaded as an artifact. The build uses the locked dependencies (`pnpm install --frozen-lockfile`), so the esbuild version is pinned by the lock file. The script must prove reproducibility: building the same commit twice produces the same zip hash.

**Terraform.** The function resource references the zip with `filename` and `source_code_hash = filebase64sha256(...)`. There is no `archive` provider, no S3 bucket for artifacts and no `aws lambda update-function-code` call in CI. `terraform init` keeps `-lockfile=readonly` and this contract adds no provider.

**Change detection.** A code change changes the bundle, so its hash changes and the plan shows an in-place update of the function. Two consecutive plans without a code change show no diff for the function. `scripts/validate-terraform.sh` must keep passing in a pull request, where no zip exists. LAB-33 confirmed the risk: `terraform validate` fails with `Call to function "filebase64sha256" failed` when the path is a literal and the file is missing. The mechanism chosen is a variable, `lambda_package_path` in `infra/envs/stage/variables.tf`, with the default `../../../apps/api/dist/lambda-package/lambda.zip`. `terraform validate` treats the variable as unknown, so it never reads the file, and a plan reads the default, so a plan without the zip fails with a clear error instead of planning an empty function. The zip is therefore never needed offline and never generated by the validation script. The proof is running `scripts/validate-terraform.sh` on a clean checkout with no `apps/api/dist`.

**Where the build runs.** The workflow installs dependencies (`pnpm install --frozen-lockfile`) and builds the zip before it assumes the AWS role, so no dependency lifecycle script or build step ever runs with AWS credentials. The script is `pnpm --filter @certlab/api package:lambda` (`apps/api/scripts/package-lambda.mjs`). It writes `apps/api/dist/lambda-package/index.mjs` (the handler is `index.handler`) and `lambda.zip`. The zip has one entry, stored without compression, with a fixed timestamp (1980-01-01) and fixed permissions, so its bytes do not depend on the zlib version. The bundle defines `require` for CommonJS dependencies, which pino (LAB-32) needs: the application writes JSON to stdout with no transport and no worker thread, and the bundle test imports the built file and runs the handler.

**One writer.** Terraform is the only writer of the function code. Because CI never updates the code outside Terraform, the console, Terraform and CI cannot drift on the code.

**Provision, update, recover.**

- Provision: the first apply creates the function from the zip built in that run.
- Update: merge to `main`; the pipeline builds, plans and applies the same saved plan.
- Recover the previous version: `git revert` on `main`, then the pipeline builds the previous source and applies the in-place update. The reproducible build makes the hash return to the previous value when the toolchain is unchanged. Published versions and aliases are outside 1.3, so there is no instant switch back. The recovery time is therefore not instant: it includes the pull request with the revert, its checks and the Code Owner approval from the second account before the merge to `main`, followed by the pipeline run. This is an accepted consequence of having no versions and aliases in 1.3.
- Limit: this only works for in-place changes. See [Failure, drift and rollback limits](#failure-drift-and-rollback-limits).

## Execution role and bootstrap

The Lambda execution role is a console-created resource that Terraform adopts, following the same pattern as the OIDC federation in [github-oidc-runbook.md](github-oidc-runbook.md#console-creation-administrator-once).

- The maintainer creates `stage-certlab-api` in the console, as `admin` on `certlab-stage`, with the exact values of the Terraform code: name `stage-certlab-api`, path `/`, trusted service `lambda.amazonaws.com`, a description stated by the code, the four standard tags (`project`, `environment`, `managed-by`, `owner`) from [stage-bootstrap.md](stage-bootstrap.md#naming-and-tags) with `managed-by = terraform`, exactly as for the federation, because Terraform adopts the role and its `default_tags` apply that value (a different value would show as a tag update in step 4 that the CI role cannot apply), and one inline policy named `stage-certlab-api`, no managed policy. The description and the four tags belong to the role only: an inline policy has neither.
- The inline policy allows only `logs:CreateLogStream` and `logs:PutLogEvents` on the log group of the function (see the [matrix](github-oidc-runbook.md#phase-13-permission-matrix)). It has no `logs:CreateLogGroup`, so Lambda cannot create a log group without retention.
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
        }
      ]
    }
    ```

- Terraform declares the role and its inline policy and adopts them with `import` blocks, so the first plan shows two imports: the role (`stage-certlab-api`) and the inline policy (import ID `stage-certlab-api:stage-certlab-api`).
- CI receives read access to that role and `iam:PassRole` on its exact ARN, with `iam:PassedToService = lambda.amazonaws.com`. CI does not create IAM roles, and every change to the execution policy goes first through the console, exactly like the CI role itself.
- The CI policy is the document rendered by `infra/modules/github-oidc` and pasted in [github-oidc-runbook.md](github-oidc-runbook.md#console-creation-administrator-once).
- The maintainer also applies the widened CI inline policy in the console, because the CI role cannot change its own policy. The order, as for every widening, is: pull request reviewed, console, then CI apply.

## Deletion guard

- The CI role has no delete action for any resource of this contract, including sub-resources such as the Lambda invoke permission and the log group. The only delete action it keeps is `s3:DeleteObject` on the native lock file of the state, which Terraform needs to release the lock.
- Mechanism: after `terraform plan -out=tfplan`, the step `Plan guard` runs `terraform show -json tfplan` and `scripts/check-stage-plan.sh`, which fails if any `resource_changes[].change.actions` contains `"delete"`. This covers `["delete"]`, `["delete","create"]` and `["create","delete"]`, so replacements are blocked too, in the root module and in child modules, and also a deposed object left by an earlier replacement. On the push to `main` it also fails on `["forget"]`. The check is an allowlist: each change must be exactly `["no-op"]`, `["create"]`, `["read"]`, `["update"]` or, on manual dispatch only, `["forget"]`, so an action that Terraform adds later fails until this page and the script accept it. A plan that is errored, incomplete, has deferred changes or is not the expected JSON fails too.
- The guard runs before `terraform apply`, on the push to `main` and on manual dispatch, also on a dispatch without apply, so a plan-only run shows the same verdict as the apply run.
- `"forget"` (a `removed` block with `destroy = false`, as in the [rollback and removal](github-oidc-runbook.md#rollback-and-removal) procedure) is accepted only on manual dispatch with a reviewed plan. On the push to `main` the guard fails it, so the run of the merge that adds the `removed` block fails at the guard by design. See [Forget a resource](#forget-a-resource).
- **Drift of the console-managed IAM resources.** The guard also fails, in both modes, when the CI federation (`module.github_oidc`) or the execution role of the API (`aws_iam_role.api_execution`, `aws_iam_role_policy.api_execution`) has any change other than `["no-op"]` or a `["forget"]` on manual dispatch. Such a plan means the console and the code differ (see [Drift](#failure-drift-and-rollback-limits)), and the CI role has no IAM write action to apply it, so without this check the apply would fail midway after changing other resources.
- It prints only resource addresses and actions, never planned values. The JSON of the plan stays in `RUNNER_TEMP`, is removed at the end of the step and is never uploaded. `scripts/test-check-stage-plan.sh` tests the guard offline with real plans from a throwaway configuration (`terraform_data` and a local state, planned and never applied against stage) and with edge cases of the JSON; the `Terraform` CI job runs it.
- LAB-34 implements the guard and documents the flow in which the maintainer deletes the resource in the console and the next plan creates it again ([Delete and recreate a resource](#delete-and-recreate-a-resource)). The guard applies from LAB-34 on. The first deploy, in LAB-33, is an exception accepted by the maintainer on 2026-12-03: it has no automatic guard, and relies on the maintainer reading `0 to destroy` in the plan and on the CI role having no delete action (see [First deploy sequence](#first-deploy-sequence)).

## Logs, throttling and routes

- **Log group.** Terraform creates `/aws/lambda/stage-certlab-api` before the function (`depends_on`), with 7-day retention and the standard tags. Without `logs:CreateLogGroup` on the execution role, the function cannot create an unmanaged group without retention.
- **Log format.** The Lambda logging format is `Text`. The application uses pino and writes JSON lines to stdout, so each line is one JSON object with the request ID (LAB-32).
- **Throttling.** The `$default` stage of the HTTP API uses a rate of 5 requests/s and a burst of 10. The Lambda has no reserved concurrency.
- **Routes.** Stage exposes only `GET /health`. There is no catch-all `$default` route, so any other path receives the API Gateway 404 without invoking the Lambda. The application 404 envelope exists only in the application and is covered by local tests (LAB-31). LAB-35 keeps the two sources of 404 distinct in its evidence.

## Stage URL before and after the domain

- **Single source.** Every use of the URL in CI, including the smoke test, starts from `terraform output -raw api_url`.
- **API id in logs.** Terraform prints the HTTP API id (`[id=...]`) on create and on every refresh, it can appear in a diff (`api_id`, the `source_arn` of the invoke permission, `invoke_url`) and in an error that quotes an API Gateway URL, and the default URL is derived from it. Two layers keep it out of the public Actions log:
  1. **Redaction of the Terraform output, from the first apply on.** The `plan` and `apply` steps run through `scripts/run-redacted.sh`, which pipes Terraform's output (both streams) through `scripts/redact-terraform-output.sh`. The filter learns the id from the `aws_apigatewayv2_api...[id=...]` line and replaces it everywhere in the following lines, and it also replaces the id in any `execute-api` host name or ARN, in `/apis/<id>` paths and in `api_id = "..."`, with `***`. It changes nothing else, keeps the exit status of Terraform (`pipefail`) and fails the step if the filter fails, so the output is never printed unfiltered. This is the only filtering of Terraform output, and it exists because the first apply creates the id after any mask could know it. The filter, the wrapper and the post-run check are tested offline by `scripts/test-redact-terraform-output.sh` (realistic output of a first apply, of an apply that fails after the API was created, and of a later plan; run by the `Terraform` CI job).
  2. **Mask before `terraform init`.** Every dispatch runs `scripts/mask-stage-api.sh`, which looks the API up by name with `aws apigatewayv2 get-apis` (the `apigateway:GET` on `/apis` that the matrix already grants) and masks the id and the `https://<id>.execute-api.<region>.amazonaws.com` URL for the GitHub runner. It prints nothing else and succeeds when the API does not exist yet. `scripts/test-mask-stage-api.sh` tests it.

  Scope and limits of the redaction. In scope, each with an offline test: the id known from the start (when the API already exists, `scripts/mask-stage-api.sh` passes it to the filter through `STAGE_API_IDS` in `GITHUB_ENV`, never to the log), case-insensitive matching in the filter and in the check, `execute-api-fips` hosts, the `[id=..., 10s elapsed]` form, provider errors that quote the id in parentheses (`reading API Gateway v2 API (<id>)`), execute-api ARNs, `/apis/<id>` paths and the `%2Fapis%2F<id>` form that an SDK URL for a tags call would contain. Diagnostic messages of the filter and the check never contain the id. Documented limits: an id printed on its own before anything identifies it on the very first apply (when no id is known yet), and URL-encoded forms that this flow does not produce, cannot be recognized by a filter; the post-run check is the safety net for them. The filter uses `index()` and a bounded walk instead of open-ended regular expressions, so long lines stay linear (a 200 KB line is tested).

  After the apply, the step `Check the log redaction` runs `scripts/check-terraform-log-redaction.sh`, also after a failed apply. It looks up the API id and fails the job if the id or an unredacted `execute-api` host name is in the redacted log. Deleting the logs of the run is therefore a **fallback**, only when that step fails (see the [first deploy sequence](#first-deploy-sequence)).
- **Before the domain (until LAB-37, step 5).** `api_url` was the default `execute-api` URL. The output is sensitive, the workflow masks the value with `add-mask` before using it, and it never goes to the job summary. Evidence in issues and pull requests records only the status code and the date. The account ID and the state bucket name stay out of logs and evidence as well.
- **After the domain.** From LAB-37, step 5, the output is `https://api.stage.certlab.app`, built from the API mapping, and the API sets `disable_execute_api_endpoint` so the default endpoint rejects every call. The output stays sensitive, so the workflow masks it exactly as before. From then on the smoke test uses the domain.

## Domain sequence

Cookies in phase 1.4 need the API and the future web UI of stage to share the same site over HTTPS, so the domain is part of 1.3.

1. **LAB-36** (parallel to LAB-33): the maintainer bought `certlab.app` at the Cloudflare Registrar.
2. **LAB-33**: first deploy of the API with the `execute-api` URL.
3. **LAB-37**: with LAB-33 and LAB-36 both done, wires `api.stage.certlab.app` to the API, in the steps below.
4. **LAB-35**: the phase wrap-up runs after LAB-37.

### LAB-37 steps

All DNS stays on Cloudflare, with no Route 53 hosted zone ([design.md, Domain](design.md#61-domain)). The maintainer creates the two stage records by hand, and CI needs no Cloudflare credentials.

Every merge to `main` applies (see [Triggers](#triggers)), so each AWS step is its own pull request, merged only when the step before it is done. Every widening of the CI policy follows the same order as before: pull request reviewed, the maintainer applies the policy rendered by the code in the console, then the merge.

| Step | Who | What | Done when |
|---|---|---|---|
| 1. Certificate | Pull request, then CI | `aws_acm_certificate.api` for `api.stage.certlab.app` in `us-east-1`, DNS validation, and the output `api_certificate_validation_records`. The CI policy gains `RequestApiCertificate` and `ManageApiCertificate` ([matrix](github-oidc-runbook.md#phase-13-permission-matrix)). The push run plans `1 to add` and no other change, and the smoke test still uses the `execute-api` URL. | The next plan shows no change. |
| 2. Validation record | Maintainer, Cloudflare | One `CNAME` in the `certlab.app` zone with the name and value of the output. DNS only (not proxied), kept for as long as the certificate exists, so ACM can renew it. | `dig CNAME` of the record name returns the value of the output, and ACM shows the certificate as `ISSUED`. |
| 3. Custom domain | Pull request, then CI | `aws_acm_certificate_validation.api` (waits up to 10 minutes for `ISSUED`), the regional domain name `api.stage.certlab.app` with `TLS_1_2`, the mapping of the root to `$default`, and the sensitive output `api_domain_target`. The CI policy gains `ManageApiDomain`, `CreateApiMapping`, `CreateApiDomain` and `CreateApiDomainWithCertificateAndTags` ([matrix](github-oidc-runbook.md#phase-13-permission-matrix)). The push run plans `3 to add` and no other change, and the smoke test still uses the `execute-api` URL. Merge only after step 2. | The apply passes and the next plan shows no change. |
| 4. API record | Maintainer, Cloudflare | `CNAME` `api.stage` to the target host name of step 3 ([Custom domain target](#custom-domain-target)), DNS only (not proxied). | `https://api.stage.certlab.app/health` answers 200, `{"status":"ok"}` and `X-Request-ID`. |
| 5. Cutover | Pull request, then CI | `api_url` points to `https://api.stage.certlab.app` and the HTTP API sets `disable_execute_api_endpoint`. No new CI permission: the update is a `PATCH` on the API, already in `WriteHttpApi`. The push run plans `1 to change` (the HTTP API, in place) and the output change, and its smoke test uses the domain. | The default endpoint rejects `/health` and the next plan shows no change. |

**Service-linked role.** The first `CreateDomainName` in an account needs the API Gateway service-linked role `AWSServiceRoleForAPIGateway`. The CI role cannot create IAM roles, so the first apply of step 3 failed with `Caller does not have permissions to create a Service Linked Role`, before the domain existed. The maintainer created the role once, in CloudShell on `certlab-stage` with `certlab-stage-read-write`, and re-ran the job:

```sh
aws iam create-service-linked-role --aws-service-name ops.apigateway.amazonaws.com
```

The production account of phase 3 needs the same step before its first custom domain.

**Validation record.** The apply log of step 1 prints `api_certificate_validation_records` under `Outputs:` (public values: the record becomes public DNS anyway). The maintainer can also read it, and later the status, with the read-only profile:

```sh
export AWS_PROFILE=certlab-stage-read AWS_REGION=us-east-1
CERT_ARN="$(aws acm list-certificates \
  --query "CertificateSummaryList[?DomainName=='api.stage.certlab.app'].CertificateArn | [0]" --output text)"
aws acm describe-certificate --certificate-arn "$CERT_ARN" \
  --query 'Certificate.{status:Status,renewal:RenewalEligibility,record:DomainValidationOptions[0].ResourceRecord}'
RECORD_NAME='paste the name from the output'
dig CNAME "$RECORD_NAME" +short
```

Keep `CERT_ARN` in the shell: it contains the account ID. `dig` must return the value of the output, and the status must be `ISSUED`, before the pull request of step 3 is merged. The certificate is not exportable, and ACM renews it automatically while it is in use and the validation record resolves.

#### Custom domain target

The target of the `api.stage` CNAME is the API Gateway domain name of the custom domain, `d-<id>.execute-api.us-east-1.amazonaws.com`. The output `api_domain_target` is sensitive, so the apply log prints `<sensitive>`; the log redaction would also rewrite the `execute-api` host name. Read it in the console (**API Gateway → Custom domain names → `api.stage.certlab.app` → Configurations → API Gateway domain name**, in `us-east-1`) or with the read-only profile:

```sh
export AWS_PROFILE=certlab-stage-read AWS_REGION=us-east-1
aws apigatewayv2 get-domain-name --domain-name api.stage.certlab.app \
  --query '{target:DomainNameConfigurations[0].ApiGatewayDomainName,status:DomainNameConfigurations[0].DomainNameStatus}'
aws apigatewayv2 get-api-mappings --domain-name api.stage.certlab.app --query 'Items[].{key:ApiMappingKey,stage:Stage}'
```

Expect the status `AVAILABLE` and one mapping with an empty key and the stage `$default`. The target becomes public DNS with the CNAME and is not the HTTP API id, which still stays out of issues and pull requests. After step 4, check the record and the API through the domain:

```sh
dig CNAME api.stage.certlab.app +short
curl -s -i https://api.stage.certlab.app/health 2>/dev/null
```

`dig` must return the target, and `curl` must show `HTTP/2 200`, an `X-Request-ID` header and `{"status":"ok"}`.

## Technical defaults and cost

- Lambda with 256 MB of memory and a 10 s timeout.
- HTTP API with payload format 2.0 and the `$default` stage with `auto_deploy`.
- The Lambda invoke permission is limited to the route `GET /health` through the `source_arn` of the permission.
- No NAT Gateway, ALB, VPC, reserved or provisioned concurrency.
- **Cost.** The API in stage is expected to cost close to USD 0 at the expected volume. The domain adds only the annual registration: its DNS stays on Cloudflare, with no Route 53 hosted zone (which would cost USD 0.50 per month), and the non-exportable public ACM certificate and the custom domain of the HTTP API have no charge of their own. Cloudflare does not charge for DNS queries on the Free, Pro and Business plans; on Enterprise, queries are part of a custom quote ([Cloudflare DNS FAQ](https://developers.cloudflare.com/dns/faq/#does-cloudflare-charge-for-or-limit-dns-queries)). [ADR-0006](adr/0006-infrastructure-aws-terraform.md) requires each pull request that adds a paid resource to include its monthly estimate, so each implementing pull request carries its own estimate.
- Every `Resource: "*"` in an IAM statement is justified in the pull request that adds it. The ones of this contract are in the [matrix](github-oidc-runbook.md#phase-13-permission-matrix).

## First deploy sequence

The maintainer runs these steps in order, after the pull request of LAB-33 is merged. The workflow is `Stage Terraform`, by dispatch from `main`.

**Hold: do not dispatch with `apply` until LAB-45 is merged and the prerequisite check below passes.** LAB-45 updates the OIDC subject of the CI role after the repository rename: `github_subject` in `infra/envs/stage/main.tf` and the trust policy documented in [github-oidc-runbook.md](github-oidc-runbook.md) carry the current repository name, and the maintainer replaces the `sub` value in the console before P1.

**Prerequisite dispatches (LAB-45, not part of the LAB-33 sequence).** They are allowed during the hold, run on the `main` that contains the corrected subject, and come before step 4:

- **P1.** Run `.github/workflows/aws-oidc-smoke.yml` (`AWS OIDC smoke test`). It must assume the CI role and end with the success message.
- **P2.** Dispatch `Stage Terraform` **without apply** on that `main`. "No change" means the plan shows no change to the federation resources (the OIDC provider, the CI role and its inline policy): no update, replace or import for them. If LAB-33 is already merged when P2 runs, the plan also shows its 2 imports and 7 creations; step 4 reviews those, and P2 only checks that nothing changes for the federation resources.

Every other dispatch, and every dispatch with `apply`, waits until P1 and P2 pass.

1. **Merge** the pull request of LAB-33 (Terraform for the function, log group, HTTP API and permissions, the build script, the build step in the manual `Stage Terraform` workflow and the widened CI policy in code).
2. **Create the execution role in the console** with the exact values of the code: name, path `/`, description, trust policy and the four tags on the role (with `managed-by = terraform`), and the inline policy `stage-certlab-api` (which has no description or tags).
3. **Apply the widened CI inline policy in the console**, the same document as in the merged code.
4. **Dispatch without apply** and review the plan. Expected: `2 to import, 7 to add, 0 to change, 0 to destroy`. The two imports are the execution role and its inline policy. The seven creations are the log group, the function, the HTTP API, the integration, the route, the stage and the Lambda permission. The federation resources show no change. The function shows `runtime = "nodejs26.x"`, `architectures = ["arm64"]`, `memory_size = 256` and `timeout = 10`. Anything else means the console and the code differ: do not apply. Also read every `update` in the plan: removing a tag from an API Gateway resource appears as an in-place update, not as a delete (see [Failure, drift and rollback limits](#failure-drift-and-rollback-limits)).
5. **Dispatch with apply.** The apply uses the plan generated by that same run, never a plan from a previous run. If an `AccessDenied` appears during the apply, stop and follow the rule for [read actions discovered later](github-oidc-runbook.md#phase-13-permission-matrix): a follow-up pull request, then check on the next plan whether the created resource is tainted or needs an `import`, and delete nothing in the console without a decision. A failed apply may already have created the HTTP API: its output is redacted like a successful one, and the `Check the log redaction` step runs after it (see step 6).
6. **Compare the plans and confirm the redaction.** Compare the plan printed by the apply run with the one reviewed in step 4. The output of both runs is redacted, so the comparison works on the logs as they are, and they stay available as evidence. Open the step `Check the log redaction` of the apply run (and of the failed run, if the apply failed): it must be green, and the id must show as `***` in the log. **Only if that step fails** (or you see an id or an `execute-api` host name in the log), open the run in GitHub and choose **Delete all logs**, keep your notes on the comparison, and open a follow-up issue for the filter. The plan of step 8 must show the id as `***` too.
7. **Check `GET /health` and the API Gateway 404.** The workflow masks the URL, and the job summary never has it, so the maintainer reads the URL with the read-only profile (below), never prints it and records only status codes and the date. `GET /health` must answer `200` with `{"status":"ok"}` and an `X-Request-ID` header. A path that does not exist must answer `404` **from API Gateway**, not from the application, and must not invoke the Lambda. The application also answers `404` (with the envelope `{"error":{"code":"not_found",...}}`), so a status code alone proves nothing: the body must be `{"message":"Not Found"}` and no log line may appear for that call. The commands are in [Read-only evidence](#read-only-evidence). Automated smoke tests start in LAB-34 (see [Stage URL](#stage-url-before-and-after-the-domain)).
8. **Dispatch without apply again.** Expected: no changes and no imports. Record in the issue only the date, the run status and that the plan matched.

**Reviewed plan versus applied plan.** Decided by the maintainer on 2026-12-03, with no change to the pipeline and no approval pause. A single dispatch plans and applies in one job, so there is no pause between them. The maintainer therefore does not review the plan of the apply run before it applies. The contract is:

- the maintainer reviews the plan of step 4 in full;
- between steps 4 and 5, nothing is merged to `main`, so the apply run builds the same commit and the same artifact;
- after step 5, the maintainer checks that the plan printed by the apply run matches the one reviewed in step 4 (same commit, same list of resources and actions, still `0 to destroy`);
- the plan of step 8 with no changes proves the state converged.

The residual risk is a divergence between the two plans that is only noticed after the apply. It is bounded by the facts that the CI role has no delete action, so a destroy cannot execute, and that the environment runs only from `main`. This matches the rule already recorded in the runbook: the apply plan must match the one reviewed.

After the first deploy, a push to `main` runs the pipeline in [Rules preserved](#rules-preserved-from-the-existing-pipeline) with the guard of LAB-34 instead of a manual review.

## Automatic deploy runbook

From LAB-34 on, `Stage Terraform` (`.github/workflows/stage-terraform.yml`) deploys stage after every merge to `main`, in the order and under the rules of [Rules preserved from the existing pipeline](#rules-preserved-from-the-existing-pipeline).

### Triggers

| Trigger | Plan and guard | Apply and smoke |
|---|---|---|
| Push to `main` (a merged pull request, also one that changes only docs) | ✓ | ✓ |
| Manual dispatch from `main`, `apply` unchecked | ✓ | — |
| Manual dispatch from `main`, `apply` checked and the [reviewed plan digest](#reviewed-plan-digest) | ✓ | ✓ |
| Pull request, fork or any other branch | — | — |

- **Pull requests and forks** never run this workflow (see [Rules preserved](#rules-preserved-from-the-existing-pipeline)). The job also checks `github.ref`.
- **Order of runs.** The concurrency group `stage-terraform` runs one at a time, never cancels a running one, and, with `queue: max`, keeps every waiting run (up to 100) in the order in which each started waiting, so a dispatch or a re-run never replaces a waiting push run. That order is not the order of the pushes, so a re-run of an older run, or a run that planned while a newer commit was merged, could still apply older code over a newer deploy. Right before the apply, the step `Check that the revision is still the tip of main` reads the tip of `main`. When it is not the commit of the run, a push run skips the apply and the smoke test with a warning and `Not applied: superseded by <commit>` in the summary; confirm that the run of that newer commit deployed it. A manual dispatch fails. When the tip of `main` cannot be read, the run fails on any event. The check and the apply happen back to back in the same run, and no other run can apply in between.
- **Re-runs.** A re-run builds and plans the commit of that run, so it applies only while that commit is still the tip of `main`. To deploy again without a new commit, dispatch from `main`: first without apply, then with apply and the digest of that plan. A commit pushed with `[skip ci]` starts no run, so it is deployed only by the next push or by a dispatch.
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

### Smoke test

`scripts/smoke-stage-api.sh` calls `GET /health` on the URL read from `terraform output -raw api_url`, which the step masks with `add-mask` first. It passes only on status 200, a body that is exactly one JSON document equal to `{"status":"ok"}`, and an `X-Request-ID` header. A failed attempt is retried 6 times in total, waiting 5, 10, 20, 30 and 30 seconds, then the step fails. Each failed attempt prints only its reason (`no response`, `status <code>`, `unexpected body`, `missing or invalid X-Request-ID`), never the URL or the body. A passing attempt prints the request id. The smoke test makes one `GET` per attempt and needs no AWS access. `scripts/test-smoke-stage-api.sh` tests the script offline against a local server, including every failure, so the failure cases are exercised without touching stage; the `Terraform` CI job runs it.

### Diagnosis

Open the failed run and read the first failed step. Before the apply, nothing changed in AWS.

| Failed step | Meaning | What to do |
|---|---|---|
| Build the Lambda zip | The code or the lock file does not build. | Fix it in a pull request. |
| Assume the CI role | The trust, the environment or its secrets do not match. | See [github-oidc-runbook.md](github-oidc-runbook.md). |
| Terraform init or plan | Backend access, a provider error or AWS denied a read. | Read the redacted log. If a lock is left behind, follow the Recovery section of [infra/README.md](../infra/README.md#recovery). |
| Plan guard | The plan has a blocked change. The step lists each address and its actions. On a manual apply, the plan may also differ from the reviewed one. | `delete` or a replace: [Delete and recreate a resource](#delete-and-recreate-a-resource). `forget` on a push: [Forget a resource](#forget-a-resource). A change of a console-managed IAM resource: fix the console or the code ([Drift](#failure-drift-and-rollback-limits)). An invalid plan: read the plan log. `differs from the reviewed plan` or a missing key: see [Reviewed plan digest](#reviewed-plan-digest). |
| Check that the revision is still the tip of main, warning `Not applied: superseded` | A push run whose commit is no longer the tip of `main`. The run passes and nothing was applied. | Confirm that the run of the newer commit in the summary deployed it (its apply and smoke test passed). If it has no run, for example after `[skip ci]`, dispatch from `main`. |
| Check that the revision is still the tip of main, failed | On any event, the tip of `main` could not be read; or a manual dispatch whose commit is no longer the tip. Nothing was applied. | Read the step log. Dispatch again from `main`, first without apply. |
| Terraform apply | AWS denied a change or the apply stopped midway. Some resources may already have changed. | Read the redacted log and check the state lock. `AccessDenied` on a tag or on the retention: see [Failure, drift and rollback limits](#failure-drift-and-rollback-limits). A resource left `tainted`: the next plan replaces it and the guard blocks it, so delete and recreate it. |
| Check the log redaction | The API id or an `execute-api` host is in the log. | Delete the logs of the run (see [First deploy sequence](#first-deploy-sequence)). |
| Smoke test | The apply finished, but stage does not answer the contract. Stage now runs the revision of this run. | `no response` or `status 5xx`: read the function logs with the read-only profile (see [Correlate a call](#correlate-a-call-in-cloudwatch-logs)). `status 404`: check the route and the stage. `unexpected body` or a missing header: a contract regression. In each case, roll back if the previous revision answered. |

### Roll back

1. Open a pull request with `git revert` of the merge that broke stage. It goes through the same checks and the Code Owner approval.
2. After the merge, the push run builds the previous source. The plan shows an in-place update of the function and the guard passes.
3. The smoke test must pass. The job summary shows the revision now live.

The limits of this rollback (in-place changes only, no emergency shutdown) are in [Failure, drift and rollback limits](#failure-drift-and-rollback-limits). A revert that would replace a resource follows [Delete and recreate a resource](#delete-and-recreate-a-resource).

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
5. Dispatch with `apply` checked and that digest in `plan_digest`. The run applies only if its plan has the same digest ([Reviewed plan digest](#reviewed-plan-digest)). The smoke test must pass.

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
- **Reverting the whole first deployment is not an emergency shutdown.** After the first apply, a public endpoint, the invoke permission and the widened CI policy exist. A `git revert` of the code does not remove those AWS resources and does not restore the old CI policy, because the CI role cannot delete and the policy is applied in the console. Stopping the API means the maintainer decides and acts. First stop new deploys: disable the workflow in GitHub, then wait for every running and pending `Stage Terraform` run to finish (the concurrency group serializes runs, not console changes, disabling does not cancel a run that already started, and a later dispatch would create the resources again). Then, for example, delete the resources in the console, then remove them from the state with a reviewed `removed` block, and restore the previous CI policy in the console.
- **Revert of a change that forces replacement.** The same applies to a `git revert` that would make Terraform replace a resource: the guard blocks it. Rollback by `git revert` works only for in-place changes (code, memory, timeout, throttling, tags). For a change that forces replacement, follow [Delete and recreate a resource](#delete-and-recreate-a-resource).
- **Removing a setting that needs a delete action.** The CI role has no `logs:DeleteRetentionPolicy`, so removing the retention of the log group would be an in-place update that fails with `AccessDenied`, the same case as the tag below. The guard does not catch it either.
- **Tag removal on API Gateway.** Removing a tag from an API Gateway resource appears in the plan as an in-place update (`["update"]`), not as a delete, so the deletion guard does not catch it. The apply would fail with `AccessDenied`, because the CI role has no `apigateway:DELETE`, and that permission is not granted, not even limited to `/tags/*`. When a plan removes a tag from an API Gateway resource, the maintainer removes that tag in the console before the apply, and the next plan shows no change for it. From LAB-34 on, the automatic apply does not pause, so the tag must be removed in the console before the merge of the pull request that removes it from the code. Between the console removal and that merge, no other merge enters `main`, because the code still declares the tag and an unrelated pipeline run would plan it as an update and add it back. A plan that puts the tag back is the same situation, not drift: remove the tag in the console again before the apply. The drift rule below does not cover API Gateway tags.
- **Drift.** A plan that proposes an update to the federation resources or to the execution role means the console and the code differ. Do not apply it. Fix one of them and plan again. The CI role has no permission to correct them. From LAB-34 on, the [deletion guard](#deletion-guard) fails such a plan before the apply.
- **Redaction filter failure.** `plan` and `apply` run through the redaction filter (see [Stage URL](#stage-url-before-and-after-the-domain)). If the filter dies, Terraform gets `SIGPIPE` and stops. A failed Terraform step whose log ends abruptly therefore means checking the state lock first (see the Recovery section of [infra/README.md](../infra/README.md#recovery)), then the log.
- **State lock.** A run that dies leaves the native lock file; the concurrency group and the S3 lock prevent overlap, and a stuck lock is handled as described in the Recovery section of [infra/README.md](../infra/README.md#recovery).

## Read-only evidence

Run after the first apply, with the read-only profile, and paste into the issue only sanitized output: never the account ID, the API ID or the `execute-api` URL. The `API_ID`, `API_URL`, `EXEC_URL` and `START` variables stay in the shell. Use a private shell and do not enable `set -x`.

```sh
export AWS_PROFILE=certlab-stage-read AWS_REGION=us-east-1
API_ID="$(aws apigatewayv2 get-apis --query "Items[?Name=='stage-certlab-api'].ApiId | [0]" --output text)"
# From LAB-37, step 5, the API answers only on its domain. EXEC_URL is the disabled default endpoint.
API_URL=https://api.stage.certlab.app
EXEC_URL="$(aws apigatewayv2 get-api --api-id "$API_ID" --query ApiEndpoint --output text)"
```

The default endpoint is disabled. The check below fails unless the API reports `DisableExecuteApiEndpoint` as `True`, `EXEC_URL` is an `execute-api` HTTPS URL (the CLI prints `None` for a missing field), and the probe gets an HTTP answer of `404`. A disabled default endpoint of an HTTP API answers `404 Not Found` (REST APIs answer `403`), per [AWS re:Post](https://repost.aws/knowledge-center/api-gateway-disable-endpoint); record the observed code after the first run. The `True` flag tells this `404` apart from a missing route. A transport error or any other code, `200` above all, fails the check. It prints neither the URL nor the API ID:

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

The API Gateway 404 without a Lambda invocation. Two things make a log check unreliable, and the procedure handles both. First, Lambda logs can take 5 to 10 minutes to be delivered, and the log of one execution environment can arrive before the log of another, so a control that has arrived does not prove that an earlier call has been delivered: the procedure waits the full 10 minutes after the control before it counts. Second, other traffic would add invocations: the procedure uses a unique `X-Request-ID` marker (the API keeps a valid incoming one, and the request logs of LAB-32 carry the request ID), so each call is identified by its own marker, and it also assumes that stage has no other traffic during the check. **The marker lines exist only when LAB-32 is deployed** (the plan is to merge it before this pull request, and this branch alone does not write the request ID to the log). Without LAB-32, replace the three marker patterns with `"REPORT"` and read the result with the same caveats: the control wait then proves less, so prefer the `Invocations` metric. If either assumption fails, or the control marker never shows up, the result is **inconclusive**: repeat it or use the `Invocations` metric.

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
    --filter-pattern "\"${MARK}-ctl\"" --query 'length(events)' --output text)"
  [ "$seen" -ge 1 ] && break
  sleep 10
done
echo "control marker lines: $seen"                                      # must be 1 or more, otherwise inconclusive
sleep 600

# The unknown path left no line with its marker, and no invocation report in its interval.
aws logs filter-log-events --log-group-name "$LOG_GROUP" --start-time "$T1" \
  --filter-pattern "\"${MARK}-nope\"" --query 'length(events)'          # expect 0
aws logs filter-log-events --log-group-name "$LOG_GROUP" --start-time "$T1" --end-time "$T2" \
  --filter-pattern '"REPORT"' --query 'length(events)'                  # expect 0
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
- **Evidence.** LAB-35 verifies the evidence of these items before it closes 1.3.

## Alarms deferred to phase 1.4

CloudWatch error alarms are not part of 1.3. Phase 1.4 (Authentication) delivers them with an SNS topic, a private destination, manual confirmation of the subscription and the CloudWatch and SNS permissions on the CI role. Observability in 1.3 is the pino logs with request ID and the 7-day retention in CloudWatch Logs. Throttling stays in 1.3. LAB-35 records the deferral in its wrap-up and aligns `docs/design.md` §10 ("uncaught errors alarmed") to this scope; this issue does not change `design.md` or the roadmap.

## Rules preserved from the existing pipeline

These rules were already recorded in the OIDC runbook and remain in force for the phase 1.3 pipeline.

- **Pull requests** run only the checks in [ci.md](ci.md), including `scripts/validate-terraform.sh`, with no AWS credentials and no `environment: stage`.
- **After a merge to `main`** one workflow, in the `stage` environment, runs in order: build, OIDC role assumption, `terraform plan -out=tfplan`, the deletion guard, `terraform apply tfplan` (the same saved plan, never a fresh apply), then a smoke test of the deployed stage.
- **Mutual exclusion.** Every workflow that writes stage state uses the concurrency group `stage-terraform` with `cancel-in-progress: false`, so applies never overlap and none is cancelled midway. `Stage Terraform` also sets `queue: max`, so no waiting run is replaced (see [Triggers](#triggers)). The native S3 lock file is the second barrier.
- **Plan retention.** The plan file stays on the runner. It is never uploaded as an artifact, because it can hold sensitive values.
- **Identity.** The role is assumed only by a job with `environment: stage` on `main`, and the CI role cannot change its own trust or permissions.
- Importing other manual resources and widening the CI role follow their own issue, with the plan reviewed first.

## Issue map

| Issue | Contribution |
|---|---|
| LAB-30 | This contract and the permission matrix (documentation only). |
| LAB-31 | `GET /health`, the 404 envelope, Zod schemas, OpenAPI, Swagger UI and contract tests. |
| LAB-32 | Request correlation with pino, sanitized 500. |
| LAB-33 | Lambda, HTTP API and permissions in Terraform, the build step in the manual `Stage Terraform` dispatch, first apply, verification of `nodejs26.x` and its fallback. |
| LAB-34 | Deploy by GitHub Actions on push to `main` (build, OIDC, saved plan, apply, smoke), including the deletion guard. |
| LAB-36 | Choose and buy the domain. |
| LAB-37 | The certificate and custom domain `api.stage.certlab.app`, with its records on Cloudflare, the domain IAM permissions, `disable_execute_api_endpoint`. |
| LAB-35 | Phase wrap-up: evidence, alarms deferral, alignment of `docs/design.md`. |
