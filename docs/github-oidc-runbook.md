# GitHub OIDC federation runbook

GitHub Actions reaches AWS through OpenID Connect: a trusted workflow trades a short-lived GitHub token for temporary credentials of one IAM role in `certlab-stage`. No AWS access key exists anywhere. Decision: [ADR-0006](adr/0006-infrastructure-aws-terraform.md). Conventions: [stage-bootstrap.md](stage-bootstrap.md#terraform-state-and-ci-identity).

The repository is public. Keep placeholders such as `<account-id>` and `<state-bucket>` as they are in the repository, issues and pull requests.

| I need to… | Go to |
| --- | --- |
| Add an AWS permission for a new resource | [Expanding the permissions](#expanding-the-permissions) |
| Apply a changed CI policy | [Generate the policy documents](#generate-the-policy-documents), then [Apply a policy change in the console](#apply-a-policy-change-in-the-console-administrator) |
| Check that the console matches the code | [Verify the policy in the console](#verify-the-policy-in-the-console) |
| Recover a lost provider or CI role | [Recreate the federation](#recreate-the-federation-administrator-recovery) |
| Fix `Assume the CI role` | [Trust](#trust) and [Private values in GitHub](#private-values-in-github) |

## What exists

| Piece | Where | Purpose |
| --- | --- | --- |
| OIDC provider `token.actions.githubusercontent.com` | `certlab-stage`, `infra/modules/github-oidc` | Trusts GitHub Actions tokens, audience `sts.amazonaws.com`. One per account. |
| IAM role `stage-certlab-ci-deploy` | `certlab-stage`, same module | The only identity CI uses. One-hour maximum session. |
| Inline policy `stage-certlab-ci-deploy` | On that role | The [permission boundary](#permission-boundary). |
| GitHub Environment `stage` | Repository settings | Role ARN, account ID, state bucket, region. Deploys only from `main`. |
| `.github/workflows/aws-oidc-smoke.yml` | Repository | Manual smoke test: assumes the role with a session policy that allows only `sts:GetCallerIdentity`. |
| `.github/workflows/stage-terraform.yml` | Repository | Plan, deletion guard, apply of that plan and smoke test of `infra/envs/stage` ([stage-api-deploy.md](stage-api-deploy.md)). |

## Trust

The trust policy allows `sts:AssumeRoleWithWebIdentity` only when both hold, with `StringEquals` and no wildcard:

- `token.actions.githubusercontent.com:aud` is `sts.amazonaws.com`;
- `token.actions.githubusercontent.com:sub` is `repo:jlucasgaspar@40281568/certlab-monorepo@1473495363:environment:stage`.

The repository uses GitHub's immutable subject format (`use_immutable_subject`): the subject carries the public numeric IDs of the owner (`40281568`) and the repository (`1473495363`), so a recreated account or repository with the same name does not match. Check it with `gh api repos/jlucasgaspar/certlab-monorepo/actions/oidc/customization/sub`.

A rename keeps the IDs but changes the names, so the role stops trusting the workflows until `github_subject` in `infra/envs/stage/main.tf`, the documents that quote it and the console `sub` are updated, in the order of [Permission boundary](#permission-boundary).

Only a job with `environment: stage` gets that subject, and the environment accepts only `main`:

| Context | `sub` claim | Result |
| --- | --- | --- |
| Job with `environment: stage` on `main` | `repo:jlucasgaspar@40281568/certlab-monorepo@1473495363:environment:stage` | Allowed |
| Job with `environment: stage` on another branch | Never issued | Blocked by GitHub |
| Pull request job (including forks) | `...:pull_request` | Denied |
| Push to a branch without an environment | `...:ref:refs/heads/<branch>` | Denied |
| Another or recreated owner or repository | `repo:<other-owner>@<other-id>/<other-repo>@<other-id>:...` | Denied |

Pull request workflows never request `id-token: write`, never declare `environment: stage` and never read its secrets. `ci.yml` keeps `contents: read`. No workflow uses `pull_request_target` with AWS. The module rejects a subject that is not `repo:<owner>@<owner-id>/<repo>@<repo-id>:environment:<name>`.

## Permission boundary

The inline policy grants only what Terraform needs for `infra/envs/stage` today. Federation and state:

- `sts:GetCallerIdentity`.
- `s3:ListBucket` on the state bucket, only with `s3:prefix` equal to `envs/stage/terraform.tfstate`.
- `s3:GetObject` and `s3:PutObject` on `envs/stage/terraform.tfstate`.
- `s3:GetObject`, `s3:PutObject` and `s3:DeleteObject` on `envs/stage/terraform.tfstate.tflock` (the native lock file).
- `iam:GetRole`, `iam:GetRolePolicy`, `iam:ListRolePolicies`, `iam:ListAttachedRolePolicies`, `iam:ListRoleTags`, `iam:GetOpenIDConnectProvider`, `iam:ListOpenIDConnectProviderTags` on the role itself and the provider.
- `ssm:GetParameter` on `/certlab/stage/database/migration-url` only (`ReadMigrationDatabaseUrl`), for the migration step. It is a `SecureString` with the AWS managed key `aws/ssm`, so no KMS action. No other SSM action and no access to the runtime URL.

The API statements are in the [phase 1.3 matrix](#phase-13-permission-matrix) and the alarm statements in [Phase 1.4 alarm permissions](#phase-14-alarm-permissions), all in the same document. Nothing else: no bootstrap state, no IAM write, no delete action on any API or alarm resource, no alarm action, no SNS, CloudFront, application bucket, Route 53 or KMS. ACM and the custom domain are limited to `api.stage.certlab.app`.

**The role cannot change its own trust or permissions** (no IAM write action). Every change to the trust policy, the inline policy, the tags or the provider follows this order:

1. A pull request changes `infra/modules/github-oidc` and lists the new actions, resources and why.
2. After review and before the CI apply, the administrator applies the same document in the console ([Apply a policy change](#apply-a-policy-change-in-the-console-administrator)).
3. `Stage Terraform` plans no change for the federation resources, then applies the rest.

A plan that wants to update the role, its policy or the provider means console and code differ. **Do not apply it.** Fix the console or the code first.

### Expanding the permissions

Each issue that adds an AWS resource widens this policy in the same pull request, with only the actions and ARNs it needs:

- Name exact ARNs or prefixes such as `stage-certlab-*`. `"Resource": "*"` needs a written justification, only for actions without resource-level permissions.
- One statement per purpose, with a `Sid` that names it.
- CI creates no IAM role. The administrator creates a workload role in the console and Terraform adopts it. CI only reads it and gets `iam:PassRole` limited to its exact ARN and target service.
- Before adding a resource, check in the pinned provider code the read actions its create and update use (for example the waiters), and add them in the same pull request.
- This role never reaches `certlab-prod`. Production gets its own role and matrix in phase 3.

### Phase 1.3 permission matrix

The permission contract for the stage API. Deploy, deletion guard and domain: [stage-api-deploy.md](stage-api-deploy.md). The document itself is [generated](#generate-the-policy-documents) from `infra/modules/github-oidc`.

Rules for every statement:

- **No delete actions.** No `lambda:DeleteFunction`, `lambda:RemovePermission`, `logs:DeleteLogGroup`, `logs:DeleteRetentionPolicy`, `apigateway:DELETE` or any other delete, including sub-resources. The one exception is `s3:DeleteObject` on the state lock file. Plans with `delete` are blocked ([deletion guard](stage-api-deploy.md#deletion-guard)).
- **Read and write.** Each resource lists the read actions the refresh uses.
- **One statement per purpose**, each with a `Sid`.
- **`iam:PassRole`** only on `stage-certlab-api`, with `iam:PassedToService` = `lambda.amazonaws.com`. `lambda:CreateFunction` with tags also needs `lambda:TagResource`.
- **No wildcards** other than the [justified ones](#wildcard-and-path-scope-justification).

#### Resources and statements

ARNs use `us-east-1` and `<account-id>`.

| Resource | Who applies | `Sid` | Read actions | Write actions | Resource and conditions |
| --- | --- | --- | --- | --- | --- |
| CI role and OIDC provider | Console (maintainer) | `ReadCallerIdentity`, `ListStateKey`, `ReadWriteState`, `ManageStateLock`, `ReadOwnFederation` | As in [Permission boundary](#permission-boundary) | As in [Permission boundary](#permission-boundary) | Unchanged. |
| CI role inline policy | Console (maintainer) | All statements below | | | The CI role cannot change its own policy. |
| Execution role `stage-certlab-api` | Console creates it; Terraform imports it | `ReadExecutionRole` | `iam:GetRole`, `iam:GetRolePolicy`, `iam:ListRolePolicies`, `iam:ListAttachedRolePolicies`, `iam:ListRoleTags` | None | `arn:aws:iam::<account-id>:role/stage-certlab-api`. |
| Pass the execution role to Lambda | CI through Terraform | `PassExecutionRoleToLambda` | None | `iam:PassRole` | Same role ARN, `StringEquals` `iam:PassedToService` = `lambda.amazonaws.com`. |
| Execution role inline policy `stage-certlab-api` (import ID `stage-certlab-api:stage-certlab-api`) | Console (maintainer) | `WriteFunctionLogs` (execution role) | None | `logs:CreateLogStream`, `logs:PutLogEvents` | `arn:aws:logs:us-east-1:<account-id>:log-group:/aws/lambda/stage-certlab-api:*`. No `logs:CreateLogGroup`. |
| Execution role, database URL | Console (maintainer) | `ReadRuntimeDatabaseUrl` (execution role) | `ssm:GetParameter` | None | `arn:aws:ssm:us-east-1:<account-id>:parameter/certlab/stage/database/runtime-url`. No KMS action (`aws/ssm`). |
| Execution role, auth secret | Console (maintainer) | `ReadAuthSecret` (execution role) | `ssm:GetParameter` | None | `arn:aws:ssm:us-east-1:<account-id>:parameter/certlab/stage/auth/secret`. No KMS action. Read at cold start only when `AUTH_ENABLED` is `true`. |
| Log group `/aws/lambda/stage-certlab-api` | CI through Terraform | `ManageApiLogGroup` | `logs:ListTagsForResource` | `logs:CreateLogGroup`, `logs:PutRetentionPolicy`, `logs:TagResource`, `logs:UntagResource` | `arn:aws:logs:us-east-1:<account-id>:log-group:/aws/lambda/stage-certlab-api` and the same ARN with `:*`. |
| Log group lookup | CI through Terraform | `DescribeLogGroups` | `logs:DescribeLogGroups` | None | `Resource: "*"`. |
| Lambda function `stage-certlab-api` | CI through Terraform | `ReadApiFunction` | `lambda:GetFunction`, `lambda:GetFunctionConfiguration`, `lambda:GetFunctionCodeSigningConfig`, `lambda:ListVersionsByFunction`, `lambda:GetPolicy`, `lambda:ListTags` | None | `arn:aws:lambda:us-east-1:<account-id>:function:stage-certlab-api`. |
| Lambda function `stage-certlab-api` | CI through Terraform | `WriteApiFunction` | None | `lambda:CreateFunction`, `lambda:UpdateFunctionCode`, `lambda:UpdateFunctionConfiguration`, `lambda:TagResource`, `lambda:UntagResource` | Same function ARN. |
| Lambda invoke permission | CI through Terraform | `GrantApiGatewayInvoke` | `lambda:GetPolicy` (in `ReadApiFunction`) | `lambda:AddPermission` | Same function ARN, `StringEquals` `lambda:Principal` = `apigateway.amazonaws.com`. The Terraform `source_arn` limits it to `GET /health`; IAM cannot enforce that. |
| HTTP API, integration, route, `$default` stage | CI through Terraform | `ReadHttpApi` | `apigateway:GET` | None | `arn:aws:apigateway:us-east-1::/apis` and `arn:aws:apigateway:us-east-1::/apis/*`. |
| HTTP API, integration, route, `$default` stage | CI through Terraform | `WriteHttpApi` | None | `apigateway:POST`, `apigateway:PUT`, `apigateway:PATCH` | Same two paths. |
| HTTP API tags | CI through Terraform | `TagHttpApi` | `apigateway:GET` | `apigateway:POST`, `apigateway:PUT` | `arn:aws:apigateway:us-east-1::/tags/*`. |
| `$default` stage tags on create | CI through Terraform | `TagHttpApiStageOnCreate` | None | `apigateway:TagResource` | `arn:aws:apigateway:us-east-1::/apis/*/stages`. See [Stage tags on create](#stage-tags-on-create). |
| ACM certificate request for `api.stage.certlab.app` | CI through Terraform | `RequestApiCertificate` | None | `acm:RequestCertificate` | `Resource: "*"` with `ForAllValues:StringEquals` `acm:DomainNames` = `api.stage.certlab.app`, `Null` `acm:DomainNames` = `false`, and `StringEquals` `acm:ValidationMethod` = `DNS`, `acm:Export` = `DISABLED`, `aws:RequestedRegion` = `us-east-1`. |
| ACM certificate of the API domain | CI through Terraform | `ManageApiCertificate` | `acm:DescribeCertificate`, `acm:ListTagsForCertificate` | `acm:AddTagsToCertificate` | `arn:aws:acm:us-east-1:<account-id>:certificate/*`. No `acm:DeleteCertificate`, no `acm:RemoveTagsFromCertificate`. |
| Custom domain `api.stage.certlab.app` and its API mapping | CI through Terraform | `ManageApiDomain` | `apigateway:GET` | `apigateway:PATCH` | `arn:aws:apigateway:us-east-1::/domainnames/api.stage.certlab.app` and `arn:aws:apigateway:us-east-1::/domainnames/api.stage.certlab.app/apimappings/*`. No `apigateway:DELETE`. |
| API mapping create | CI through Terraform | `CreateApiMapping` | None | `apigateway:POST` | `arn:aws:apigateway:us-east-1::/domainnames/api.stage.certlab.app/apimappings`. |
| Custom domain create | CI through Terraform | `CreateApiDomain` | None | `apigateway:POST` | `arn:aws:apigateway:us-east-1::/domainnames`, `ForAllValues:StringEquals` `apigateway:Request/EndpointType` = `REGIONAL` and `apigateway:Request/SecurityPolicy` = `TLS_1_2`, and `Null` = `false` for both keys (multivalued keys: `ForAllValues` alone matches a request without the key). |
| Custom domain create, extra actions | CI through Terraform | `CreateApiDomainWithCertificateAndTags` | None | `apigateway:PUT`, `apigateway:AddCertificateToDomain`, `apigateway:TagResource` | `arn:aws:apigateway:us-east-1::/domainnames` and `arn:aws:apigateway:us-east-1::/domainnames/api.stage.certlab.app`. See [Custom domain on create](#custom-domain-on-create). |

**Tag and retention removals fail.** Without `apigateway:DELETE`, Terraform cannot delete the HTTP API or remove a tag from an API Gateway resource. Without `logs:DeleteRetentionPolicy`, it cannot remove the log group retention. Both show as an in-place `update`, pass the deletion guard and fail the apply with `AccessDenied`. The maintainer makes that change in the console before the apply. Lambda and log group tag removals work (`lambda:UntagResource`, `logs:UntagResource`).

**`AccessDenied` during an apply** (a read action discovered later):

1. Stop.
2. Open a pull request that adds that one action, with its justification and exact scope, never a wildcard. The maintainer widens the policy in the console first.
3. On the next plan, check the created resource: a replacement (tainted) or a create of an existing name (needs an `import` block).
4. Never delete the resource in the console without a maintainer decision.

#### Condition keys

A condition key that an action does not support restricts nothing and can deny the call. Check each action in the [Service Authorization Reference](https://docs.aws.amazon.com/service-authorization/latest/reference/reference.html) before adding a condition. No API Gateway statement uses a tag condition, so the CI role can write any API Gateway v2 API in `us-east-1` of `certlab-stage`, where the stage API is the only one.

#### Stage tags on create

API Gateway authorizes the default tags of `CreateStage` as `apigateway:TagResource` on `/apis/<api-id>/stages`, which the reference does not list (an IAM validation warning is expected). A later tag change targets `/apis/<api-id>/stages/$default`, outside this scope: if denied, follow the `AccessDenied` steps above.

#### Custom domain on create

`CreateDomainName` is a `POST` on `/domainnames` with the host name in the body, so no ARN limits it to `api.stage.certlab.app`. The residual scope is bounded:

- `CreateApiDomain` requires a regional endpoint and `TLS_1_2` and denies a request without either key.
- A new domain needs an ACM certificate for its name, and the CI role can request one only for `api.stage.certlab.app`. It cannot list or delete domain names.
- `apigateway:AddCertificateToDomain`, `apigateway:PUT` and `apigateway:TagResource` are granted in advance, scoped to this domain and the collection.
- If an apply is still denied, stop, open a pull request with that one action, and check the next plan.

#### Wildcard and path-scope justification

| Scope | Why |
| --- | --- |
| `Resource: "*"` for `sts:GetCallerIdentity` and `logs:DescribeLogGroups` | No resource-level permission. `DescribeLogGroups` only lists metadata. |
| `/apis`, `/apis/*`, `/tags/*` and `/apis/*/stages` | HTTP API IDs are generated by AWS. The paths cover API Gateway v2 only, not `/domainnames/*`, `/restapis/*` or VPC links. |
| `...:log-group:/aws/lambda/stage-certlab-api:*` | Covers the log streams Lambda creates. |
| `Resource: "*"` for `acm:RequestCertificate` | No resource type. The request keys limit it to one domain, DNS validation, non-exportable, `us-east-1`. The `Null` check makes the domain key required. |
| `...:certificate/*` | The certificate ID is generated by ACM. No request, delete or tag removal. |
| `/domainnames` and `/apimappings/*` | `CreateDomainName` acts on the collection; the mapping ID is generated by AWS. Every other path names `api.stage.certlab.app`. |
| `route53:` actions | None. All DNS stays on Cloudflare. |

### Phase 1.4 alarm permissions

The [error alarms](stage-api-deploy.md#error-alarms): four CloudWatch metric alarms named `stage-certlab-api-*`, with no actions. The matrix rules apply.

| Resource | Who applies | `Sid` | Read actions | Write actions | Resource and conditions |
| --- | --- | --- | --- | --- | --- |
| Metric alarms `stage-certlab-api-*` | CI through Terraform | `ReadApiAlarms` | `cloudwatch:DescribeAlarms`, `cloudwatch:ListTagsForResource` | None | `arn:aws:cloudwatch:us-east-1:<account-id>:alarm:stage-certlab-api-*`. |
| Metric alarms `stage-certlab-api-*` | CI through Terraform | `WriteApiAlarms` | None | `cloudwatch:PutMetricAlarm` | Same prefix, `Null` `cloudwatch:AlarmActions` = `true`: no action in any alarm state. |
| Metric alarm tags | CI through Terraform | `TagApiAlarms` | None | `cloudwatch:TagResource`, `cloudwatch:UntagResource` | Same prefix. No `cloudwatch:DeleteAlarms`. |

- **Name prefix.** A new alarm outside `stage-certlab-api-` fails the apply with `AccessDenied`. `infra/envs/stage/tests/alarms.tftest.hcl` catches it in the pull request.
- **No alarm actions.** The `Null` condition means the CI role cannot point an alarm at SNS, EC2, Auto Scaling, Systems Manager or Lambda.
- **Regression checks.** `scripts/test-stage-ci-policy.sh` (run by CI) compares these three statements exactly. It fails if any statement can grant SNS, if another statement can grant CloudWatch, or if an Allow uses `NotAction` or `NotResource`.

## Private values in GitHub

All in the `stage` environment, never at repository level or in the repository.

| Name | Type | Content |
| --- | --- | --- |
| `AWS_ROLE_ARN` | Environment secret | ARN of `stage-certlab-ci-deploy`. |
| `AWS_ACCOUNT_ID` | Environment secret | The `certlab-stage` account ID. GitHub masks it in every log line. |
| `TF_STATE_BUCKET` | Environment secret | State bucket name (`stage-certlab-tfstate-` plus the private suffix). |
| `STAGE_PLAN_DIGEST_KEY` | Environment secret | Key of the [reviewed plan digest](stage-api-deploy.md#reviewed-plan-digest). |
| `AWS_REGION` | Environment variable | `us-east-1`. Not private. |

The workflows set `mask-aws-account-id`, never print the caller identity, and keep the plan file on the runner.

## Generate the policy documents

Never copy a policy by hand. Generate it from the commit you apply:

```sh
scripts/render-stage-ci-policy.sh            # inline permission policy
scripts/render-stage-ci-policy.sh --trust    # trust policy
```

- **Needs** Terraform (`infra/.terraform-version`) and `jq`. No AWS access and no credentials.
- **Prints** the document with `<account-id>` and `<state-bucket>`. Same output on every run of the same commit.
- **Fails** if the module call gains an unknown argument, or if the output has a 12-digit number.

`scripts/compare-iam-policy.sh <expected.json> <actual.json>` compares two documents by meaning (statements by `Sid`, order ignored, everything else exact).

## Apply a policy change in the console (administrator)

1. Get the pull request that changes `infra/modules/github-oidc` reviewed.
2. On that commit: `scripts/render-stage-ci-policy.sh > policy.json`. Replace `<account-id>` and `<state-bucket>` in that local file only. Never commit or paste it.
3. In the console, as `admin` with `certlab-stage-read-write` on `certlab-stage`: **IAM → Roles → `stage-certlab-ci-deploy` → Permissions → `stage-certlab-ci-deploy` → Edit → JSON**. Replace the whole document and save. Delete the local file.
4. [Verify the policy](#verify-the-policy-in-the-console), then merge. The push run must plan no change for the federation resources.

A trust change follows the same steps with `--trust`, in **IAM → Roles → `stage-certlab-ci-deploy` → Trust relationships**.

## Verify the policy in the console

Run from the repository root, in bash, with the read-only profile. The block:

- drops exported AWS credentials and always reads `certlab-stage` with `certlab-stage-read`;
- fills the real account ID and state bucket into the rendered documents and compares them with AWS, so another account or bucket shows as a difference;
- checks that the role has only this inline policy and no attached policy;
- stops at the first error and masks errors through `scripts/compare-iam-policy.sh`.

After a difference, treat the output as private: read it locally and never paste it anywhere.

```sh
(
  set -euo pipefail
  unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_PROFILE
  export AWS_REGION=us-east-1
  tmp="$(mktemp -d)"
  trap 'rm -r "$tmp"' EXIT
  # Read-only call with the stage profile; on failure, print the error masked.
  aws_read() {
    aws --profile certlab-stage-read "$@" 2>"$tmp/error" ||
      { scripts/compare-iam-policy.sh --mask <"$tmp/error" >&2; return 1; }
  }
  account="$(aws_read sts get-caller-identity --query Account --output text)"
  bucket="$(aws_read s3api list-buckets --output text \
    --query "Buckets[?starts_with(Name, 'stage-certlab-tfstate-')].Name")"
  [[ "$account" =~ ^[0-9]{12}$ ]] || { echo 'FAIL: account ID not read'; exit 1; }
  [[ "$bucket" =~ ^stage-certlab-tfstate-[a-z0-9]{8,24}$ ]] || { echo 'FAIL: expected exactly one state bucket'; exit 1; }
  # Real values in place of the placeholders of the rendered documents.
  fill() {
    jq --arg account "$account" --arg bucket "$bucket" \
      'walk(if type == "string" then gsub("<account-id>"; $account) | gsub("<state-bucket>"; $bucket) else . end)'
  }
  scripts/render-stage-ci-policy.sh | fill > "$tmp/expected.json"
  aws_read iam get-role-policy --role-name stage-certlab-ci-deploy --policy-name stage-certlab-ci-deploy \
    --query PolicyDocument --output json > "$tmp/actual.json"
  scripts/compare-iam-policy.sh "$tmp/expected.json" "$tmp/actual.json"
  scripts/render-stage-ci-policy.sh --trust | fill > "$tmp/expected-trust.json"
  aws_read iam get-role --role-name stage-certlab-ci-deploy \
    --query Role.AssumeRolePolicyDocument --output json > "$tmp/actual-trust.json"
  scripts/compare-iam-policy.sh "$tmp/expected-trust.json" "$tmp/actual-trust.json"
  inline="$(aws_read iam list-role-policies --role-name stage-certlab-ci-deploy --query 'PolicyNames' --output json | jq -c .)"
  attached="$(aws_read iam list-attached-role-policies --role-name stage-certlab-ci-deploy \
    --query 'length(AttachedPolicies)' --output json)"
  [[ "$inline" == '["stage-certlab-ci-deploy"]' && "$attached" == 0 ]] ||
    { echo 'FAIL: expected only the inline policy stage-certlab-ci-deploy and no attached policy'; exit 1; }
  echo 'Role policies: only the inline policy, no attached policy.'
)
```

**Expected:** `IAM policies are equivalent` twice and the role policies line.

## Recreate the federation (administrator, recovery)

CI cannot create the identity it runs as. The administrator recreates only the missing piece in the console, as `admin` with `certlab-stage-read-write` on `certlab-stage` ([the exception](stage-bootstrap.md#human-access-and-root)). Every value must match the Terraform code exactly.

1. **IAM → Identity providers → Add provider.** OpenID Connect, URL `https://token.actions.githubusercontent.com`, audience `sts.amazonaws.com`, the four tags below. If a provider for that URL exists, fix its audience and tags in place instead.
2. **IAM → Roles.** If `stage-certlab-ci-deploy` exists, replace its trust policy with the [rendered](#generate-the-policy-documents) one if the provider was recreated, check its tags, and go to step 3. Otherwise **Create role → Custom trust policy** with the rendered trust policy and the real account ID. Skip permissions. Name `stage-certlab-ci-deploy`, description `GitHub Actions role for trusted workflows of the stage environment.`, path `/`, maximum session 1 hour, the four tags below.
3. **The role → Permissions.** If the inline policy `stage-certlab-ci-deploy` is missing, **Add permissions → Create inline policy → JSON** with the rendered policy, real account ID and bucket, named `stage-certlab-ci-deploy`. Attach no managed policy.
4. [Verify the policy](#verify-the-policy-in-the-console) and run the [negative check](#negative-check).
5. Run **AWS OIDC smoke test** on `main`. Expected: `OIDC smoke test passed: stage-certlab-ci-deploy/github-<run-id>-<attempt>`.
6. Dispatch **Stage Terraform** from `main` without apply. Expected: no change for the federation resources. If the state lost them, the plan shows their imports from `infra/envs/stage/imports.tf`; apply only that reviewed plan ([Reviewed plan digest](stage-api-deploy.md#reviewed-plan-digest)).

Tags on the provider and the role:

| Key | Value |
| --- | --- |
| `project` | `certlab` |
| `environment` | `stage` |
| `managed-by` | `terraform` |
| `owner` | `certlab-maintainer` |

## GitHub configuration (maintainer, once)

1. **Settings → Environments → New environment** `stage`. **Deployment branches and tags → Selected branches and tags**: only `main`. Administrators cannot bypass.
2. Add the secrets `AWS_ROLE_ARN`, `AWS_ACCOUNT_ID`, `TF_STATE_BUCKET` and the variable `AWS_REGION` = `us-east-1`. Paste values at the prompt (`gh secret set AWS_ROLE_ARN --env stage`).
3. **Settings → Actions → General → Allow specified actions**: add `aws-actions/configure-aws-credentials@*`. SHA pinning stays enforced.
4. Confirm no `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` or similar exists: `gh secret list`, `gh secret list --env stage`, `gh variable list`, `gh variable list --env stage`.

## Negative check

Read the trust policy (`aws iam get-role --role-name stage-certlab-ci-deploy --query Role.AssumeRolePolicyDocument`). Confirm:

- exactly one statement, action `sts:AssumeRoleWithWebIdentity`, the provider as the only principal;
- `StringEquals` on `aud` and `sub` with the values of [Trust](#trust);
- the `stage` environment allows only `main`.

## Rollback and removal

The provider and the role carry `prevent_destroy`, but only while their configuration exists. Deleting the module call or a resource from the code drops that rule and plans a destroy. The CI role cannot run it (`AccessDenied`), but a more privileged identity could. **Never apply a plan that destroys a federation resource.** Use the `removed` block instead.

To stop managing them without deleting them:

1. Check that nothing else reads `ci_role_arn` (`git grep ci_role_arn`), then delete it from `infra/envs/stage/outputs.tf`.
2. Delete `infra/envs/stage/imports.tf`.
3. Replace the module call in `infra/envs/stage/main.tf` with:

```hcl
removed {
  from = module.github_oidc

  lifecycle {
    destroy = false
  }
}
```

The push run fails at the deletion guard (`forget` is allowed only on manual dispatch). Dispatch `Stage Terraform` without apply to review the plan, then with apply to drop them from the state and leave them in AWS ([Forget a resource](stage-api-deploy.md#forget-a-resource)). Deleting them for real is a separate maintainer decision, and every workflow loses AWS access.
