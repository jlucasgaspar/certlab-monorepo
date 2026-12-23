# GitHub OIDC federation runbook

GitHub Actions reaches AWS through OpenID Connect: a trusted workflow trades a short-lived GitHub token for temporary credentials of one IAM role in `certlab-stage`. No AWS access key exists anywhere. Decision: [ADR-0006](adr/0006-infrastructure-aws-terraform.md). Conventions: [stage-bootstrap.md](stage-bootstrap.md#terraform-state-and-ci-identity).

The repository is public. Keep placeholders such as `<account-id>` and `<state-bucket>` as they are in the repository, issues and pull requests.

| I need to… | Go to |
| --- | --- |
| Add an AWS permission for a new resource | [Expanding the permissions](#expanding-the-permissions) |
| Apply a changed CI policy | [Generate](../commands/stage-oidc.md#generate-the-policy-documents), then [apply in the console](../commands/stage-oidc.md#apply-a-policy-change-in-the-console-administrator) |
| Check that the console matches the code | [Verify the policy](../commands/stage-oidc.md#verify-the-policy-in-the-console) |
| Move from the inline policy to the managed policies (LAB-66) | [Split the inline policy](../commands/stage-oidc.md#split-the-inline-policy-lab-66) |
| Recover a lost provider or CI role | [Recreate the federation](../commands/stage-oidc.md#recreate-the-federation-administrator-recovery) |
| Fix `Assume the CI role` | [Trust](#trust) and [Private values in GitHub](#private-values-in-github) |

## What exists

| Piece | Where | Purpose |
| --- | --- | --- |
| OIDC provider `token.actions.githubusercontent.com` | `certlab-stage`, `infra/modules/github-oidc` | Trusts GitHub Actions tokens, audience `sts.amazonaws.com`. One per account. |
| IAM role `stage-certlab-ci-deploy` | `certlab-stage`, same module | The only identity CI uses. One-hour maximum session. |
| Seven managed policies `stage-certlab-ci-deploy-<theme>` | Attached to that role only | The [permission boundary](#permission-boundary), one policy per theme ([Managed policies](#managed-policies)). |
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

The managed policies grant only what Terraform needs for `infra/envs/stage` today. Federation and state:

- `sts:GetCallerIdentity`.
- `s3:ListBucket` on the state bucket, only with `s3:prefix` equal to `envs/stage/terraform.tfstate`.
- `s3:GetObject` and `s3:PutObject` on `envs/stage/terraform.tfstate`.
- `s3:GetObject`, `s3:PutObject` and `s3:DeleteObject` on `envs/stage/terraform.tfstate.tflock` (the native lock file).
- `iam:GetRole`, `iam:GetRolePolicy`, `iam:ListRolePolicies`, `iam:ListAttachedRolePolicies`, `iam:ListRoleTags`, `iam:GetOpenIDConnectProvider`, `iam:ListOpenIDConnectProviderTags` on the role itself and the provider.
- `ssm:GetParameter` on `/certlab/stage/database/migration-url` only (`ReadMigrationDatabaseUrl`), for the migration step. It is a `SecureString` with the AWS managed key `aws/ssm`, so no KMS action. No other SSM action and no access to the runtime URL.

The API statements are in the [phase 1.3 matrix](#phase-13-permission-matrix) and the alarm statements in [Phase 1.4 alarm permissions](#phase-14-alarm-permissions), split by theme in [Managed policies](#managed-policies). Nothing else: no bootstrap state, no IAM write, no delete action on any API or alarm resource, no alarm action, no SNS, CloudFront, application bucket, Route 53 or KMS. ACM and the custom domain are limited to `api.stage.certlab.app`.

**The role cannot change its own trust or permissions** (no IAM write action). Every change to the trust policy, a managed policy or its attachment, the tags or the provider follows this order:

1. A pull request changes `infra/modules/github-oidc` and lists the new actions, resources and why.
2. After review and before the CI apply, the administrator applies the same document in the console ([Apply a policy change](#apply-a-policy-change-in-the-console-administrator)).
3. `Stage Terraform` plans no change for the federation resources, then applies the rest.

A plan that wants to update the role, an attachment or the provider means console and code differ. **Do not apply it.** Fix the console or the code first. The plan does not see the content of the managed policies; the [verification](../commands/stage-oidc.md#verify-the-policy-in-the-console) does.

### Managed policies

Seven customer managed policies, one per theme, generated from `infra/modules/github-oidc` (`scripts/render-stage-ci-policy.sh --summary`). Their union equals the former inline policy statement by statement, checked by `scripts/test/test-stage-ci-policy.sh` against `scripts/test/fixtures/stage-ci-inline-policy-before-lab-66.json`.

| Policy | `Sid`s | Scope | Size (characters, placeholders) |
| --- | --- | --- | --- |
| `stage-certlab-ci-deploy-state` | `ReadCallerIdentity`, `ListStateKey`, `ReadWriteState`, `ManageStateLock` | Caller identity, the state key and its lock file | 644 |
| `stage-certlab-ci-deploy-migration` | `ReadMigrationDatabaseUrl` | The migrator URL parameter | 213 |
| `stage-certlab-ci-deploy-iam` | `ReadOwnFederation`, `ReadExecutionRole`, `PassExecutionRoleToLambda` | Reads of the CI role, the provider and the execution role, and `iam:PassRole` of the execution role to Lambda | 856 |
| `stage-certlab-ci-deploy-lambda` | `ManageApiLogGroup`, `DescribeLogGroups`, `ReadApiFunction`, `WriteApiFunction`, `GrantApiGatewayInvoke` | The API function and its log group | 1,270 |
| `stage-certlab-ci-deploy-http-api` | `ReadHttpApi`, `WriteHttpApi`, `TagHttpApi`, `TagHttpApiStageOnCreate` | API Gateway v2 APIs and their tags | 685 |
| `stage-certlab-ci-deploy-api-domain` | `RequestApiCertificate`, `ManageApiCertificate`, `ManageApiDomain`, `CreateApiMapping`, `CreateApiDomain`, `CreateApiDomainWithCertificateAndTags` | The certificate and custom domain of the API | 1,611 |
| `stage-certlab-ci-deploy-alarms` | `ReadApiAlarms`, `WriteApiAlarms`, `TagApiAlarms` | The `stage-certlab-api-*` alarms | 632 |

- **Consumer:** `stage-certlab-ci-deploy` only. No policy is shared: no other role needs the same actions, resources and conditions, and every policy names CI-specific resources. Attach one to another role only after a review shows that role needs exactly that access; the verification fails on any other user.
- **Quotas** (read in the stage account; the dated evidence is on LAB-66): 20 attached policies per role, 6,144 characters per managed policy. Seven attachments; the largest policy is 1,611 characters, and the real bucket name adds at most 96 to the state policy. The test fails above either limit.
- **Who manages what:** the maintainer creates and edits the policies in the console. Terraform adopts only the attachments (`aws_iam_role_policy_attachment.ci`), which it reads with `iam:ListAttachedRolePolicies`. Adopting the policies would need `iam:GetPolicy` and `iam:GetPolicyVersion`, which the CI role does not have, so **`terraform plan` does not detect a change to a policy's content**. The read-only [verification](../commands/stage-oidc.md#verify-the-policy-in-the-console) is that control.
- **Plan guard:** unchanged. Any create, update or delete in `module.github_oidc`, including an attachment, blocks the apply; `forget` only passes on manual dispatch.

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
| CI role managed policies | Console (maintainer) | All statements below, by [theme](#managed-policies) | | | The CI role cannot change its own policies or attachments. |
| Execution role `stage-certlab-api` | Console creates it; Terraform imports it | `ReadExecutionRole` | `iam:GetRole`, `iam:GetRolePolicy`, `iam:ListRolePolicies`, `iam:ListAttachedRolePolicies`, `iam:ListRoleTags` | None | `arn:aws:iam::<account-id>:role/stage-certlab-api`. |
| Pass the execution role to Lambda | CI through Terraform | `PassExecutionRoleToLambda` | None | `iam:PassRole` | Same role ARN, `StringEquals` `iam:PassedToService` = `lambda.amazonaws.com`. |
| Execution role inline policy `stage-certlab-api` (import ID `stage-certlab-api:stage-certlab-api`) | Console (maintainer) | `WriteFunctionLogs` (execution role) | None | `logs:CreateLogStream`, `logs:PutLogEvents` | `arn:aws:logs:us-east-1:<account-id>:log-group:/aws/lambda/stage-certlab-api:*`. No `logs:CreateLogGroup`. |
| Execution role, database URL | Console (maintainer) | `ReadRuntimeDatabaseUrl` (execution role) | `ssm:GetParameter` | None | `arn:aws:ssm:us-east-1:<account-id>:parameter/certlab/stage/database/runtime-url`. No KMS action (`aws/ssm`). |
| Execution role, auth secret | Console (maintainer) | `ReadAuthSecret` (execution role) | `ssm:GetParameter` | None | `arn:aws:ssm:us-east-1:<account-id>:parameter/certlab/stage/auth/secret`. No KMS action. Read at cold start only when `AUTH_ENABLED` is `true`. |
| Execution role, OAuth credentials | Console (maintainer) | `ReadOAuthCredentials` (execution role) | `ssm:GetParameter` | None | `arn:aws:ssm:us-east-1:<account-id>:parameter/certlab/stage/auth/google-client-id`, `.../google-client-secret`, `.../github-client-id` and `.../github-client-secret`. No KMS action. Read at cold start only when `AUTH_ENABLED` is `true`. |
| Execution role, Resend API key | Console (maintainer) | `ReadEmailApiKey` (execution role) | `ssm:GetParameter` | None | `arn:aws:ssm:us-east-1:<account-id>:parameter/certlab/stage/auth/resend-api-key`. No KMS action: the parameter uses `aws/ssm` ([stage auth email](../commands/stage-auth-email.md)). |
| Execution role, SES send (until LAB-78 closes) | Console (maintainer) | `SendAuthEmail` (execution role) | None | `ses:SendEmail` | `arn:aws:ses:us-east-1:<account-id>:identity/stage.certlab.app` and the email address identities `arn:aws:ses:us-east-1:<account-id>:identity/*@*` (the verified recipients of the sandbox), with `ses:FromAddress` = `no-reply@stage.certlab.app` ([stage auth email](../commands/stage-auth-email.md)). Kept only for a revert to SES; the pull request that closes LAB-78 removes it. |
| Log group `/aws/lambda/stage-certlab-api` | CI through Terraform | `ManageApiLogGroup` | `logs:ListTagsForResource` | `logs:CreateLogGroup`, `logs:PutRetentionPolicy`, `logs:TagResource`, `logs:UntagResource` | `arn:aws:logs:us-east-1:<account-id>:log-group:/aws/lambda/stage-certlab-api` and the same ARN with `:*`. |
| Log group lookup | CI through Terraform | `DescribeLogGroups` | `logs:DescribeLogGroups` | None | `Resource: "*"`. |
| Lambda function `stage-certlab-api` | CI through Terraform | `ReadApiFunction` | `lambda:GetFunction`, `lambda:GetFunctionConfiguration`, `lambda:GetFunctionCodeSigningConfig`, `lambda:ListVersionsByFunction`, `lambda:GetPolicy`, `lambda:ListTags` | None | `arn:aws:lambda:us-east-1:<account-id>:function:stage-certlab-api`. |
| Lambda function `stage-certlab-api` | CI through Terraform | `WriteApiFunction` | None | `lambda:CreateFunction`, `lambda:UpdateFunctionCode`, `lambda:UpdateFunctionConfiguration`, `lambda:TagResource`, `lambda:UntagResource` | Same function ARN. |
| Lambda invoke permission | CI through Terraform | `GrantApiGatewayInvoke` | `lambda:GetPolicy` (in `ReadApiFunction`) | `lambda:AddPermission` | Same function ARN, `StringEquals` `lambda:Principal` = `apigateway.amazonaws.com`. The Terraform `source_arn` limits each permission to its route (`GET /health`, `/auth/*`, `GET` and `OPTIONS /v1/me`); IAM cannot enforce that. |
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
- **Regression checks.** `scripts/test/test-stage-ci-policy.sh` (run by CI) compares these three statements exactly. It fails if any statement can grant SNS, if another statement can grant CloudWatch, or if an Allow uses `NotAction` or `NotResource`. The same test checks the union against the former inline policy, the size and attachment quotas, `iam:PassRole`, the state scope and that no IAM action other than reads is granted, and proves each check fails on an altered copy.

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

## Procedures

The steps live in [`commands/stage-oidc.md`](../commands/stage-oidc.md). Never copy a policy by hand: render it from the commit you apply.

### Generate the policy documents

`scripts/render-stage-ci-policy.sh` (`--policy <name>` for one policy, `--summary` for sizes, `--trust` for the trust policy): [Generate the policy documents](../commands/stage-oidc.md#generate-the-policy-documents).

### Apply a policy change in the console (administrator)

After review and before the merge, in the order of [Permission boundary](#permission-boundary): [Apply a policy change](../commands/stage-oidc.md#apply-a-policy-change-in-the-console-administrator).

### Verify the policy in the console

Read-only comparison of the console with the rendered documents: [Verify the policy](../commands/stage-oidc.md#verify-the-policy-in-the-console).

### Recreate the federation (administrator, recovery)

Recreate only the missing provider, role or policy: [Recreate the federation](../commands/stage-oidc.md#recreate-the-federation-administrator-recovery). One-time GitHub setup and the negative check are in the same command.

### Rollback and removal

**Never apply a plan that destroys a federation resource.** Stop managing them with a `removed` block: [Rollback and removal](../commands/stage-oidc.md#rollback-and-removal).
