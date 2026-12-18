# GitHub OIDC federation runbook

GitHub Actions reaches AWS through OpenID Connect. A trusted workflow exchanges a short-lived GitHub token for temporary credentials of one IAM role in `certlab-stage`. No AWS access key exists in GitHub, in the repository or anywhere else. The decision is in [ADR-0006](adr/0006-infrastructure-aws-terraform.md), and the conventions it applies are in [stage-bootstrap.md](stage-bootstrap.md#terraform-state-and-ci-identity).

The repository is public. This page uses placeholders such as `<account-id>` and `<state-bucket>`. Never replace them in the repository, in an issue or in a pull request.

## What exists

| Piece | Where | Purpose |
|---|---|---|
| OIDC provider `token.actions.githubusercontent.com` | `certlab-stage`, declared in `infra/modules/github-oidc` | Trusts tokens issued by GitHub Actions, audience `sts.amazonaws.com`. One per account. |
| IAM role `stage-certlab-ci-deploy` | `certlab-stage`, same module | The only identity CI uses. One-hour maximum session. |
| Inline policy `stage-certlab-ci-deploy` | On that role | The permission boundary described below. |
| GitHub Environment `stage` | Repository settings | Holds the role ARN, account ID, state bucket name and region. Deploys only from `main`. |
| `.github/workflows/aws-oidc-smoke.yml` | Repository | Manual smoke test: assumes the role with a session policy that allows only `sts:GetCallerIdentity`, and checks the caller identity. |
| `.github/workflows/stage-terraform.yml` | Repository | `plan` of `infra/envs/stage`, the deletion guard, `apply` of that same plan and a smoke test: on every push to `main`, or by manual dispatch, which applies only when asked. |

## Trust

The trust policy allows `sts:AssumeRoleWithWebIdentity` only when both conditions hold, with `StringEquals` and no wildcard:

- `token.actions.githubusercontent.com:aud` is `sts.amazonaws.com`;
- `token.actions.githubusercontent.com:sub` is `repo:jlucasgaspar@40281568/certlab-monorepo@1473495363:environment:stage`.

The repository uses GitHub's immutable subject format (`use_immutable_subject` in the repository OIDC settings). The subject carries the numeric IDs of the owner (`40281568`) and of the repository (`1473495363`) next to their names. If the account or the repository is deleted and someone recreates one with the same name, the IDs differ and its tokens do not match. The IDs are public in the GitHub API and are not private identifiers. Check the format with `gh api repos/jlucasgaspar/certlab-monorepo/actions/oidc/customization/sub`.

Renaming the repository or the owner keeps the IDs but changes the names in the subject, so the role stops trusting the workflows until `github_subject` in `infra/envs/stage/main.tf`, the documents that quote it and the console `sub` value are updated, in the order of [Permission boundary](#permission-boundary).

GitHub sets that subject only for a job that declares `environment: stage` in this repository. The environment accepts deployments only from `main`, so only reviewed code that went through a pull request can obtain the token. Every other context has a different subject and is denied by the trust policy:

| Context | `sub` claim | Result |
|---|---|---|
| Job with `environment: stage` on `main` | `repo:jlucasgaspar@40281568/certlab-monorepo@1473495363:environment:stage` | Allowed |
| Job with `environment: stage` on another branch | Never issued: the environment rejects the branch before the job starts | Blocked by GitHub |
| Pull request job (including forks) | `repo:jlucasgaspar@40281568/certlab-monorepo@1473495363:pull_request` | Denied by the trust policy |
| Push to a branch without an environment | `repo:jlucasgaspar@40281568/certlab-monorepo@1473495363:ref:refs/heads/<branch>` | Denied by the trust policy |
| Another repository, a fork's own workflows, or a recreated account or repository with the same name | `repo:<other-owner>@<other-id>/<other-repo>@<other-id>:...` | Denied by the trust policy |

Pull request workflows also never request `id-token: write`, never declare `environment: stage` and never read the environment secrets. `ci.yml` keeps `contents: read`. No workflow uses `pull_request_target` with AWS.

The module rejects a subject that is not `repo:<owner>@<owner-id>/<repo>@<repo-id>:environment:<name>`, so neither a wildcard nor the mutable name-only format can be introduced by mistake.

## Permission boundary

The inline policy grants only what Terraform needs to run `infra/envs/stage` today. The bullets below are the federation and the state; the phase 1.3 statements for the API (Lambda, HTTP API, log group and the execution role) are listed in the [matrix](#phase-13-permission-matrix), and the phase 1.4 statements for the error alarms in [Phase 1.4 alarm permissions](#phase-14-alarm-permissions). All of them are part of the same document:

- `sts:GetCallerIdentity`. STS allows it without a policy; it is listed to make the check explicit.
- `s3:ListBucket` on the state bucket, only with `s3:prefix` equal to `envs/stage/terraform.tfstate`.
- `s3:GetObject` and `s3:PutObject` on `envs/stage/terraform.tfstate`.
- `s3:GetObject`, `s3:PutObject` and `s3:DeleteObject` on `envs/stage/terraform.tfstate.tflock`, the native lock file.
- Read-only IAM actions on the role itself and on the OIDC provider (`iam:GetRole`, `iam:GetRolePolicy`, `iam:ListRolePolicies`, `iam:ListAttachedRolePolicies`, `iam:ListRoleTags`, `iam:GetOpenIDConnectProvider`, `iam:ListOpenIDConnectProviderTags`), so Terraform can import and refresh them.
- `ssm:GetParameter` on `/certlab/stage/database/migration-url` only (`ReadMigrationDatabaseUrl`, LAB-52), for the migration step of the stage workflow. Terraform does not read it. The parameter is a `SecureString` with the AWS managed key `aws/ssm`, which every principal of the account can use through SSM ([Systems Manager guide](https://docs.aws.amazon.com/systems-manager/latest/userguide/sysman-paramstore-access.html)), so the policy has no KMS action. No `ssm:GetParameters`, `ssm:GetParametersByPath` or any other SSM action, and no access to the runtime URL.

Beyond the phase 1.3 matrix and the phase 1.4 alarm statements it grants nothing else: no access to the bootstrap state, no IAM write, no delete action on any API or alarm resource, no alarm action, no SNS permission, and no CloudFront, application bucket, Route 53 or KMS permission, and no SSM permission other than the migration URL above. ACM and the API Gateway custom domain are limited to the LAB-37 statements for `api.stage.certlab.app`.

**The role cannot change its own trust or permissions.** It has no IAM write action. A role that could rewrite its own policy could grant itself administrator access from any workflow that reaches it. So every change to the trust policy, the inline policy, the tags or the provider follows this order:

1. A pull request changes `infra/modules/github-oidc`. Its description lists the new actions and resources and why the issue needs them.
2. After the review, and before the CI apply, the administrator applies the same document in the console with `certlab-stage-read-write` (see [Apply a policy change in the console](#apply-a-policy-change-in-the-console-administrator)).
3. The `Stage Terraform` workflow plans with no change for the federation resources, then applies the rest.

A plan that wants to update the role, its policy or the provider means the console and the code differ. Do not apply it. Fix the console or the code first.

### Expanding the permissions

Each issue that introduces an AWS resource also widens this policy, in the same pull request, with only the actions and resource ARNs that resource needs. Rules:

- Name exact resource ARNs or name prefixes such as `stage-certlab-*`. `"Resource": "*"` needs a written justification in the pull request, for actions that do not support resource-level permissions.
- Use one statement per purpose, with a `Sid` that names it.
- CI creates no IAM role. A workload role, such as the Lambda execution role of phase 1.3, is created by the administrator in the console and adopted by Terraform. CI only reads it and receives `iam:PassRole` limited to its exact ARN and to the target service.
- Production gets its own role and its own decision in phase 3. This role never reaches `certlab-prod`.

### Phase 1.3 permission matrix

This is the permission contract of phase 1.3 for the API in stage. The deploy contract, the deletion guard and the domain are in [stage-api-deploy.md](stage-api-deploy.md). The matrix names actions and ARN scopes. The policy document itself is not copied here: [generate it](#generate-the-policy-documents) from `infra/modules/github-oidc`. The ACM certificate and the API Gateway custom domain with its API mapping are the domain statements ([domain sequence](stage-api-deploy.md#domain-sequence)). There is no Route 53 permission: all DNS stays on Cloudflare.

Rules for every statement:

- **No delete actions.** The CI role has no `lambda:DeleteFunction`, `lambda:RemovePermission`, `logs:DeleteLogGroup`, `logs:DeleteRetentionPolicy`, `apigateway:DELETE` or any other delete action for these resources, including sub-resources such as the invoke permission. The one delete action it keeps is `s3:DeleteObject` on the state lock file, which Terraform needs to release the lock. Plans with `delete` are blocked before the apply ([deletion guard](stage-api-deploy.md#deletion-guard)).
- **Read and write.** Each resource lists the read actions that the Terraform refresh uses, not only the write actions.
- **One statement per purpose**, each with a `Sid`.
- **`iam:PassRole`** only on the exact ARN of `stage-certlab-api`, with `iam:PassedToService` equal to `lambda.amazonaws.com`. `lambda:CreateFunction` with tags also needs `lambda:TagResource`.
- **No wildcards** other than the two justified below.

#### Resources and statements

ARNs use `us-east-1` and the placeholder `<account-id>`.

| Resource | Who applies | `Sid` | Read actions | Write actions | Resource and conditions |
|---|---|---|---|---|---|
| CI role and OIDC provider (existing) | Console (maintainer) | `ReadCallerIdentity`, `ListStateKey`, `ReadWriteState`, `ManageStateLock`, `ReadOwnFederation` | As in [Permission boundary](#permission-boundary) | As in [Permission boundary](#permission-boundary) | Unchanged. |
| CI role inline policy (this matrix) | Console (maintainer) | All statements below | | | The CI role cannot change its own policy. |
| Execution role `stage-certlab-api` | Console (maintainer) creates it; Terraform adopts it with `import` | `ReadExecutionRole` | `iam:GetRole`, `iam:GetRolePolicy`, `iam:ListRolePolicies`, `iam:ListAttachedRolePolicies`, `iam:ListRoleTags` | None | `arn:aws:iam::<account-id>:role/stage-certlab-api`. |
| Pass the execution role to Lambda | CI through Terraform | `PassExecutionRoleToLambda` | None | `iam:PassRole` | `arn:aws:iam::<account-id>:role/stage-certlab-api`, condition `StringEquals` `iam:PassedToService` = `lambda.amazonaws.com`. |
| Execution role inline policy `stage-certlab-api` (import ID `stage-certlab-api:stage-certlab-api`; no description or tags, those belong to the role) | Console (maintainer) | `WriteFunctionLogs` (in the execution role) | None | `logs:CreateLogStream`, `logs:PutLogEvents` | `arn:aws:logs:us-east-1:<account-id>:log-group:/aws/lambda/stage-certlab-api:*`. No `logs:CreateLogGroup`. |
| Execution role inline policy, database URL (phase 1.4, LAB-52) | Console (maintainer) | `ReadRuntimeDatabaseUrl` (in the execution role) | `ssm:GetParameter` | None | `arn:aws:ssm:us-east-1:<account-id>:parameter/certlab/stage/database/runtime-url`. No KMS action: the AWS managed key `aws/ssm` decrypts it. The role reads no other parameter but the auth secret below. |
| Execution role inline policy, auth secret (phase 1.4, LAB-54) | Console (maintainer) | `ReadAuthSecret` (in the execution role) | `ssm:GetParameter` | None | `arn:aws:ssm:us-east-1:<account-id>:parameter/certlab/stage/auth/secret`. No KMS action: the AWS managed key `aws/ssm` decrypts it. Read at cold start only when `AUTH_ENABLED` is `true`. |
| Log group `/aws/lambda/stage-certlab-api` | CI through Terraform | `ManageApiLogGroup` | `logs:ListTagsForResource` | `logs:CreateLogGroup`, `logs:PutRetentionPolicy`, `logs:TagResource`, `logs:UntagResource` | `arn:aws:logs:us-east-1:<account-id>:log-group:/aws/lambda/stage-certlab-api` and the same ARN with `:*`. |
| Log group lookup | CI through Terraform | `DescribeLogGroups` | `logs:DescribeLogGroups` | None | `Resource: "*"`, see the [justification](#wildcard-and-path-scope-justification). |
| Lambda function `stage-certlab-api` | CI through Terraform | `ReadApiFunction` | `lambda:GetFunction`, `lambda:GetFunctionConfiguration`, `lambda:GetFunctionCodeSigningConfig`, `lambda:ListVersionsByFunction`, `lambda:GetPolicy`, `lambda:ListTags` | None | `arn:aws:lambda:us-east-1:<account-id>:function:stage-certlab-api`. |
| Lambda function `stage-certlab-api` | CI through Terraform | `WriteApiFunction` | None | `lambda:CreateFunction`, `lambda:UpdateFunctionCode`, `lambda:UpdateFunctionConfiguration`, `lambda:TagResource`, `lambda:UntagResource` | Same function ARN. |
| Lambda invoke permission (`aws_lambda_permission`) | CI through Terraform | `GrantApiGatewayInvoke` | `lambda:GetPolicy` (in `ReadApiFunction`) | `lambda:AddPermission` | Same function ARN, condition `StringEquals` `lambda:Principal` = `apigateway.amazonaws.com`. The `source_arn` in the Terraform resource limits invocation to the route `GET /health`; IAM cannot enforce that value. |
| HTTP API, integration, route, stage, `$default` stage settings | CI through Terraform | `ReadHttpApi` | `apigateway:GET` | None | `arn:aws:apigateway:us-east-1::/apis` and `arn:aws:apigateway:us-east-1::/apis/*`. |
| HTTP API, integration, route, stage, `$default` stage settings | CI through Terraform | `WriteHttpApi` | None | `apigateway:POST`, `apigateway:PUT`, `apigateway:PATCH` | Same two paths. |
| HTTP API tags | CI through Terraform | `TagHttpApi` | `apigateway:GET` | `apigateway:POST`, `apigateway:PUT` | `arn:aws:apigateway:us-east-1::/tags/*`. `PATCH` on the tagged resource is in `WriteHttpApi`. |
| `$default` stage tags on create | CI through Terraform | `TagHttpApiStageOnCreate` | None | `apigateway:TagResource` | `arn:aws:apigateway:us-east-1::/apis/*/stages`. See [Stage tags on create](#stage-tags-on-create). |
| ACM certificate request for `api.stage.certlab.app` | CI through Terraform | `RequestApiCertificate` | None | `acm:RequestCertificate` | `Resource: "*"` with conditions: `ForAllValues:StringEquals` `acm:DomainNames` = `api.stage.certlab.app`, `Null` `acm:DomainNames` = `false`, and `StringEquals` `acm:ValidationMethod` = `DNS`, `acm:Export` = `DISABLED` and `aws:RequestedRegion` = `us-east-1`. See the [justification](#wildcard-and-path-scope-justification). |
| ACM certificate of the API domain | CI through Terraform | `ManageApiCertificate` | `acm:DescribeCertificate`, `acm:ListTagsForCertificate` | `acm:AddTagsToCertificate` | `arn:aws:acm:us-east-1:<account-id>:certificate/*`. The certificate ID is generated by ACM. No `acm:DeleteCertificate` and no `acm:RemoveTagsFromCertificate`. |
| Custom domain `api.stage.certlab.app` and its API mapping | CI through Terraform | `ManageApiDomain` | `apigateway:GET` | `apigateway:PATCH` | `arn:aws:apigateway:us-east-1::/domainnames/api.stage.certlab.app` and `arn:aws:apigateway:us-east-1::/domainnames/api.stage.certlab.app/apimappings/*`. The mapping ID is generated by AWS. No `apigateway:DELETE`. |
| API mapping create | CI through Terraform | `CreateApiMapping` | None | `apigateway:POST` | `arn:aws:apigateway:us-east-1::/domainnames/api.stage.certlab.app/apimappings`. |
| Custom domain create | CI through Terraform | `CreateApiDomain` | None | `apigateway:POST` | `arn:aws:apigateway:us-east-1::/domainnames`, conditions `ForAllValues:StringEquals` `apigateway:Request/EndpointType` = `REGIONAL` and `apigateway:Request/SecurityPolicy` = `TLS_1_2`, and `Null` = `false` for both keys, because both are multivalued (`ArrayOfString`) and `ForAllValues` alone matches a request without the key. See [Custom domain on create](#custom-domain-on-create) for the residual scope. |
| Custom domain create, extra actions | CI through Terraform | `CreateApiDomainWithCertificateAndTags` | None | `apigateway:PUT`, `apigateway:AddCertificateToDomain`, `apigateway:TagResource` | `arn:aws:apigateway:us-east-1::/domainnames` and `arn:aws:apigateway:us-east-1::/domainnames/api.stage.certlab.app`. See [Custom domain on create](#custom-domain-on-create). |

The HTTP API permissions use HTTP verbs over path ARNs, not Lambda-style action names: `GET` reads, `POST` creates, `PUT` and `PATCH` update, `DELETE` removes. Without `apigateway:DELETE`, Terraform can create and update the HTTP API, but it cannot delete it, and it cannot remove a tag from an API Gateway resource, because the documented mapping of `UntagResource` is `apigateway:DELETE` together with `apigateway:PATCH`. Removing a tag from an HTTP API resource appears in the plan as an in-place `update`, so the deletion guard does not block it and the apply would fail with `AccessDenied`. The maintainer removes that tag in the console before the apply. `apigateway:DELETE` is not granted, not even limited to `/tags/*`. Removing a tag from the Lambda function or the log group is an in-place change, so `lambda:UntagResource` and `logs:UntagResource` are included. Removing the retention of the log group is the same case as the API Gateway tag: an in-place update that fails with `AccessDenied`, because the CI role has no `logs:DeleteRetentionPolicy`.

**Rule for read actions discovered later.** The matrix lists the read actions the maintainer approved. A pull request does not add a read action speculatively. On the first plan of a new resource it does not exist yet, so a missing read action usually surfaces during the apply, right after a create succeeded, and can leave a created resource that is tainted or missing from the state. If an `AccessDenied` appears during the apply, stop. The fix is a new pull request that adds that one action, with its justification and the exact resource scope, never a wildcard; the maintainer widens the policy in the console first. On the next plan, check what Terraform proposes for the created resource: a replacement (it is tainted) or a create of a name that already exists (it needs an `import` block). The CI role cannot delete, so never delete the resource in the console without a decision from the maintainer.

Before a pull request adds a resource, check in the pinned provider code the read actions that its create and update use (for example the waiters after create), and add the missing ones in the same pull request.

#### Condition keys

A condition key that an action does not support restricts nothing and can deny the call. Before a statement adds a condition, check the action in the [Service Authorization Reference](https://docs.aws.amazon.com/service-authorization/latest/reference/reference.html), on the pages for [API Gateway V2](https://docs.aws.amazon.com/service-authorization/latest/reference/list_apigatewayv2.html), [API Gateway](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonapigatewaymanagement.html), [Lambda](https://docs.aws.amazon.com/service-authorization/latest/reference/list_lambda.html), [CloudWatch Logs](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazoncloudwatchlogs.html), [IAM](https://docs.aws.amazon.com/service-authorization/latest/reference/list_iam.html) and [ACM](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awscertificatemanager.html). The matrix above records the conditions in force. The per-action research behind them is archived in Linear (LAB-33 and LAB-37; see [where to find it](../README.md#project-history-and-archived-records)).

For API Gateway, no statement uses a tag condition, for these reasons:

- A `POST` that creates an HTTP API, stage, route or integration has no resource ID before it succeeds, so an ARN with an ID cannot name it in advance.
- The pages list `aws:ResourceTag` on the child types (stage, route, integration), but do not say that a child inherits the tags of its API. A condition that relies on inheritance could deny every call, so the contract does not depend on it.
- The reference defines no tag resource type for the `/tags/*` paths, and it does not list a Stage or tags resource type for `apigateway:PUT`, so tag conditions on those calls are unclear.
- The scope is therefore the paths `/apis`, `/apis/*` and `/tags/*` in `us-east-1`. The residual effect is that the CI role can write any HTTP or WebSocket API (API Gateway v2) of the account in that Region. In `certlab-stage` the stage API is the only one, and tag conditions can be added later if another one appears and a plan and apply prove them in practice.

#### Stage tags on create

`CreateStage` is allowed by `WriteHttpApi`, but the call carries the provider default tags, and API Gateway authorizes them as the named action `apigateway:TagResource` on `/apis/<api-id>/stages`. Without `TagHttpApiStageOnCreate`, creating the `$default` stage fails with `AccessDenied` (observed in LAB-33).

- The Service Authorization Reference does not list `apigateway:TagResource` (it maps tagging to HTTP verbs), so IAM policy validation may warn that the action is unknown. That warning is expected.
- Scope: only `apigateway:TagResource`, only on `/apis/*/stages` in `us-east-1`. The wildcard keeps the API ID out of this public repository ([stage-api-deploy.md](stage-api-deploy.md) masks and redacts it), and a replaced API gets a new ID. No `UntagResource`.
- It covers creating the stage only. A later tag change on the existing stage targets `/apis/<api-id>/stages/$default`, which this scope does not match. That case is not granted in advance: if a plan shows a tag update on the stage and the apply is denied, a new pull request follows the same rule.
- Removing the tags from the stage is not an option: the provider `default_tags` put the [standard tags](stage-bootstrap.md#naming-and-tags) on every taggable resource.

#### Custom domain on create

**Residual scope.** `CreateDomainName` is a `POST` on the `/domainnames` collection, and the host name is in the request body, so no ARN limits it to `api.stage.certlab.app`. `CreateApiDomain` requires a regional endpoint and `TLS_1_2`, and denies a request without either key. A new domain name also needs an ACM certificate for that name in the account, and the CI role can request one only for `api.stage.certlab.app`. The CI role cannot list domain names (no `GET` on the collection) and cannot delete any. If a request key turns out absent from the call, the apply fails before the domain exists, and a follow-up pull request adjusts it.

Granted in advance, because each failed apply costs a pull request, a console change and a merge:

- **`apigateway:AddCertificateToDomain`.** The operation table of API Gateway V2 lists it for `CreateDomainName` and `UpdateDomainName`. The page describes it as an extra control for mTLS certificates, and this domain uses no mTLS, so the call may not evaluate it. Scoped to this domain and the `/domainnames` collection.
- **`apigateway:PUT`.** The same operation table lists it for `CreateDomainName`. Same scope.
- **`apigateway:TagResource`.** The provider sends its default tags with `CreateDomainName`. In LAB-33, `CreateStage` with tags was authorized as this named action, which the reference does not list (see [Stage tags on create](#stage-tags-on-create)). The same may apply here. Scoped to this domain and the `/domainnames` collection, with no `UntagResource`.
- If an apply is still denied, the rule for an `AccessDenied` during the apply applies: stop, open a pull request with that one action, and check the next plan.

#### Wildcard and path-scope justification

| Scope | Why |
|---|---|
| `Resource: "*"` for `sts:GetCallerIdentity` (existing) | The action has no resource-level permission. |
| `Resource: "*"` for `logs:DescribeLogGroups` | The CloudWatch Logs page defines no resource type for this action, so it cannot be scoped by ARN. It only lists log group metadata, and the statement grants no other action. |
| `/apis`, `/apis/*` and `/tags/*` for `apigateway:` verbs, and `/apis/*/stages` for `apigateway:TagResource` | HTTP API IDs are generated by AWS, so exact ARNs are unknown before the first apply. Tag conditions are not usable (see above). The paths cover HTTP and WebSocket APIs (API Gateway v2) only: domain names (`/domainnames/*`), REST APIs (`/restapis/*`) and VPC links are outside them. |
| `...:log-group:/aws/lambda/stage-certlab-api:*` for the execution role | The `:*` suffix is required to cover the log streams, whose names Lambda generates per execution environment. |
| `Resource: "*"` for `acm:RequestCertificate` (LAB-37) | The ACM page defines no resource type for this action, so it cannot be scoped by ARN. The request keys limit it instead: only `api.stage.certlab.app`, only DNS validation, only a non-exportable certificate and only in `us-east-1`. ForAllValues alone also matches a request without the domain key, so a `Null` check makes the key required. If a key turns out absent from the request, the apply fails before anything is created, and a follow-up pull request adjusts it. |
| `...:certificate/*` for the ACM read and tag actions (LAB-37) | The certificate ID is generated by ACM, so the exact ARN is unknown before the first apply. The statement grants no request, delete or tag removal. |
| `/domainnames` collection and `/apimappings/*` (LAB-37) | `CreateDomainName` acts on the collection, so its path is needed for the create actions only, with the request keys and the residual scope in [Custom domain on create](#custom-domain-on-create). The API mapping ID is generated by AWS, so the mapping path ends in `*`. Every other path names `api.stage.certlab.app`. |
| `route53:` actions | None. All DNS of `certlab.app` stays on Cloudflare ([design.md, Domain](design.md#61-domain)). |

Production gets its own role and its own matrix in phase 3.

### Phase 1.4 alarm permissions

LAB-50 adds the [error alarms](stage-api-deploy.md#error-alarms) of the stage API: four CloudWatch metric alarms named `stage-certlab-api-*`, with no actions. The rules of the [phase 1.3 matrix](#phase-13-permission-matrix) apply: no delete action, read actions next to the write actions, one statement per purpose. The research behind each action is the pinned provider code (`aws_cloudwatch_metric_alarm` in `hashicorp/aws` 6.74.0) and the Service Authorization Reference page for [CloudWatch](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazoncloudwatch.html).

| Resource | Who applies | `Sid` | Read actions | Write actions | Resource and conditions |
|---|---|---|---|---|---|
| Metric alarms `stage-certlab-api-*` | CI through Terraform | `ReadApiAlarms` | `cloudwatch:DescribeAlarms`, `cloudwatch:ListTagsForResource` | None | `arn:aws:cloudwatch:us-east-1:<account-id>:alarm:stage-certlab-api-*`. The provider reads an alarm with `DescribeAlarms` filtered by its name and the metric alarm type; the CloudWatch guide requires a `*` scope only for composite alarms. |
| Metric alarms `stage-certlab-api-*` | CI through Terraform | `WriteApiAlarms` | None | `cloudwatch:PutMetricAlarm` | Same prefix, condition `Null` `cloudwatch:AlarmActions` = `true`: the request sets no action in any alarm state. |
| Metric alarm tags | CI through Terraform | `TagApiAlarms` | None | `cloudwatch:TagResource`, `cloudwatch:UntagResource` | Same prefix. `PutMetricAlarm` with tags also needs `cloudwatch:TagResource`. No `cloudwatch:DeleteAlarms`. |

- **Alarm name prefix.** Alarm names are chosen in the code, not generated by AWS, so the prefix names only the alarms of this API. A new alarm whose name does not start with `stage-certlab-api-` fails the apply with `AccessDenied`; `infra/envs/stage/tests/alarms.tftest.hcl` catches that in the pull request.
- **No alarm actions.** The [CloudWatch guide](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/iam-cw-condition-keys-alarm-actions.html) describes `cloudwatch:AlarmActions` as the actions an alarm can start when it changes to any state, `ALARM`, `OK` or `INSUFFICIENT_DATA`. The `Null` condition allows `PutMetricAlarm` only when that key is absent, so the CI role cannot point an alarm at an SNS topic or at an EC2, Auto Scaling, Systems Manager or Lambda action. The pinned provider sends an action list only when it is not empty (`aws_cloudwatch_metric_alarm`), so the alarms of the code match.
- **Regression checks.** `scripts/test-stage-ci-policy.sh`, run by CI, renders the policy and compares the three statements above exactly (Allow, the action set, the resource and the condition). It fails if any statement can grant an SNS action, if any other statement can grant a CloudWatch action, by name or by wildcard, or if an Allow statement uses `NotAction` or `NotResource`. `infra/envs/stage/tests/alarms.tftest.hcl` checks the alarm names and that no alarm has an action.

## Private values in GitHub

All of them live in the `stage` environment, never at repository level and never in the repository.

| Name | Type | Content |
|---|---|---|
| `AWS_ROLE_ARN` | Environment secret | ARN of `stage-certlab-ci-deploy`. |
| `AWS_ACCOUNT_ID` | Environment secret | The `certlab-stage` account ID. Being a secret, GitHub masks it in every log line, including inside ARNs printed by Terraform. |
| `TF_STATE_BUCKET` | Environment secret | Name of the state bucket (`stage-certlab-tfstate-` plus the private suffix). |
| `STAGE_PLAN_DIGEST_KEY` | Environment secret | Random key of the reviewed plan digest that a manual apply must match ([stage-api-deploy.md](stage-api-deploy.md#reviewed-plan-digest)). |
| `AWS_REGION` | Environment variable | `us-east-1`. Not private. |

The workflows also set `mask-aws-account-id`, never print the caller identity, and keep the Terraform plan file on the runner. Terraform marks the bucket name and the role ARN as sensitive.

## Generate the policy documents

The trust policy and the inline permission policy of the CI role are rendered by `infra/modules/github-oidc`. Never copy them by hand from an older document: generate them from the code of the commit you are applying.

```sh
scripts/render-stage-ci-policy.sh            # inline permission policy
scripts/render-stage-ci-policy.sh --trust    # trust policy
```

The script needs Terraform (the version in `infra/.terraform-version`) and `jq`. It calls the module with the arguments of `infra/envs/stage` and prints the document with the placeholders `<account-id>` and `<state-bucket>`. It never contacts AWS and needs no credentials: the AWS provider points to a closed local port, the caller identity is a test override, and only the IAM policy documents are computed, by the provider version locked in `infra/envs/stage/.terraform.lock.hcl` (`terraform init` downloads it from the registry unless `TF_PLUGIN_CACHE_DIR` holds it). The output is the same on every run of the same commit. The script fails if the module call in `infra/envs/stage/main.tf` gains an argument it does not know, or if the output contains a 12-digit number.

`scripts/compare-iam-policy.sh <expected.json> <actual.json>` compares two policy documents by meaning: statements by `Sid`, with the order of statements, actions, resources and condition values ignored, and everything else exact. Use it to check a document before you paste it and to [verify the console](#verify-the-policy-in-the-console).

## Apply a policy change in the console (administrator)

The CI role cannot change its own policy, so every change in `infra/modules/github-oidc` reaches AWS through the console first, in the order of [Permission boundary](#permission-boundary):

1. The pull request that changes the module is reviewed (see [Permission boundary](#permission-boundary)).
2. On the commit of that pull request, render the document: `scripts/render-stage-ci-policy.sh > policy.json`. Replace `<account-id>` and `<state-bucket>` in that local file only; never commit it, and never paste it into an issue or a pull request.
3. In the console, as `admin` with `certlab-stage-read-write` on `certlab-stage`: **IAM → Roles → `stage-certlab-ci-deploy` → Permissions → `stage-certlab-ci-deploy` → Edit → JSON**. Replace the whole document with the local file and save. Delete the local file.
4. [Verify the policy](#verify-the-policy-in-the-console), then merge. The push run must plan no change for the federation resources.

A change to the trust policy follows the same steps with `--trust`, in **IAM → Roles → `stage-certlab-ci-deploy` → Trust relationships**.

## Verify the policy in the console

With the read-only profile, compare the policies in AWS with the ones rendered from the code. Run it from the repository root, in bash. The block drops any exported AWS credentials and passes `--profile certlab-stage-read` to every call, so it always reads `certlab-stage`. It puts the exact account ID of that profile and the exact name of the stage state bucket into the rendered documents, in place of their unique placeholders, and compares them with the documents read from AWS as they are, so an ARN of another account or another bucket shows as a difference. It also checks that the role has only this inline policy and no attached managed policy. It stops at the first error: a failed render, a failed read, a difference or an unexpected policy list. When the policies match, the output holds only counts and fixed messages. The difference and every AWS CLI error go through the mask of `scripts/compare-iam-policy.sh`, which hides bucket names, 12-digit numbers and the HTTP API id shapes that `scripts/redact-terraform-output.sh` knows. The mask cannot know every private value, so after a difference treat the output as private: read it locally, and never paste it into an issue, a pull request or a chat. The documents with real values exist only in a private temporary directory, removed at the end.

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

The block must print `IAM policies are equivalent` twice and the role policies line.

## Recreate the federation (administrator, recovery)

CI cannot create the identity it runs as. If the OIDC provider or the CI role is lost, the administrator recreates only the missing piece in the console with `certlab-stage-read-write` on `certlab-stage`, as `admin` (the exception in [stage-bootstrap.md](stage-bootstrap.md#human-access-and-root)). No CLI profile is used. Every value must match the Terraform code exactly, because the role cannot correct a difference later.

1. **IAM → Identity providers → Add provider.** Type OpenID Connect, provider URL `https://token.actions.githubusercontent.com`, audience `sts.amazonaws.com`. Add the four tags below. If a provider for that URL already exists, do not create a second one: check its audience and tags and fix them in place.
2. **IAM → Roles.** If `stage-certlab-ci-deploy` still exists, do not create it again (IAM rejects a duplicate name): open it, replace its trust policy with the [rendered](#generate-the-policy-documents) one if the provider was recreated, check its tags, and go to step 3. Otherwise, **Create role → Custom trust policy**: paste the [rendered](#generate-the-policy-documents) trust policy with the real account ID. Skip the permission step. Name `stage-certlab-ci-deploy`, description `GitHub Actions role for trusted workflows of the stage environment.`, path `/`, maximum session duration 1 hour. Add the four tags below.
3. **The role → Permissions.** If the inline policy `stage-certlab-ci-deploy` exists, leave it to step 4. Otherwise, **Add permissions → Create inline policy → JSON**: paste the rendered permission policy with the real account ID and bucket name and name it `stage-certlab-ci-deploy`. Attach no managed policy.
4. [Verify the policy](#verify-the-policy-in-the-console) and run the [negative check](#negative-check).
5. Run **AWS OIDC smoke test** from the **Actions** tab on `main`. It must end with `OIDC smoke test passed: stage-certlab-ci-deploy/github-<run-id>-<attempt>`.
6. Dispatch **Stage Terraform** from `main` without apply. Terraform finds the resources by their ARNs, which do not change with the same names, so the plan must show no change for the federation resources. If the state no longer has them, the plan shows their imports from `infra/envs/stage/imports.tf`; then follow [Reviewed plan digest](stage-api-deploy.md#reviewed-plan-digest) to apply only that reviewed plan.

Tags on the provider and the role (the provider `default_tags`):

| Key | Value |
|---|---|
| `project` | `certlab` |
| `environment` | `stage` |
| `managed-by` | `terraform` |
| `owner` | `certlab-maintainer` |

The first creation and adoption of the federation is archived in Linear (LAB-23; see [where to find it](../README.md#project-history-and-archived-records)).

## GitHub configuration (maintainer, once)

1. **Settings → Environments → New environment** `stage`. Under **Deployment branches and tags**, choose **Selected branches and tags** and add only `main`. Do not allow administrators to bypass the protection rules.
2. In the environment, add the secrets `AWS_ROLE_ARN`, `AWS_ACCOUNT_ID` and `TF_STATE_BUCKET`, and the variable `AWS_REGION` = `us-east-1`. Paste values at the prompt (for example `gh secret set AWS_ROLE_ARN --env stage`) so they stay out of shell history.
3. **Settings → Actions → General → Allow specified actions**: add `aws-actions/configure-aws-credentials@*`. SHA pinning stays enforced.
4. Confirm there is no `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` or similar secret or variable at repository or environment level: `gh secret list`, `gh secret list --env stage`, `gh variable list` and `gh variable list --env stage` print names only.

## Negative check

A safe negative test would need a token for another context, which only another workflow can request. Instead, the check is deterministic: read the trust policy (`aws iam get-role --role-name stage-certlab-ci-deploy --query Role.AssumeRolePolicyDocument`) and confirm it has exactly one statement, the action `sts:AssumeRoleWithWebIdentity`, the provider as the only principal, and `StringEquals` on `aud` and `sub` with the values above. With `StringEquals`, any subject in the table above other than the environment one is denied. Confirm also that the `stage` environment allows only `main`.

## Rollback and removal

The provider and the role carry `prevent_destroy`. While their configuration exists, a plan that would destroy them fails, for example after a rename that forces replacement.

The protection lives in the configuration, so it does not cover removing it. If the module call or one of the resources is deleted from the code, for example by reverting this module, Terraform drops the `prevent_destroy` rule with it and plans to destroy what is still in the state. The CI role cannot execute that plan, because it has no IAM write action, so the apply fails with `AccessDenied`. A more privileged identity could execute it. Review every plan that destroys a federation resource and do not apply it: use the `removed` block below instead.

To stop managing them without deleting them:

1. Check that nothing else reads the `ci_role_arn` output (`git grep ci_role_arn`), then delete it from `infra/envs/stage/outputs.tf`. It references `module.github_oidc`, and Terraform cannot plan while it points to a module that no longer exists.
2. Delete `infra/envs/stage/imports.tf`.
3. Replace the module call in `infra/envs/stage/main.tf` with this block:

```hcl
removed {
  from = module.github_oidc

  lifecycle {
    destroy = false
  }
}
```

The push run of that merge fails at the deletion guard, because `forget` is allowed only on manual dispatch. A `Stage Terraform` dispatch without apply shows the plan for review, and the next dispatch with apply drops them from the state and leaves them in AWS (see [Forget a resource](stage-api-deploy.md#forget-a-resource)). Deleting them for real is a separate decision: the administrator removes them in the console, and every workflow loses AWS access.

## Phase 1.3 deploy contract

Phase 1.3 extends `Stage Terraform` without changing the identity rules: pull requests never receive AWS credentials and never declare `environment: stage`, the `stage` environment runs only from `main`, and the CI role cannot change its own trust or policy. The full contract (artifact, deletion guard, automatic deploy, rollback, domain, HTTP contract) is in [stage-api-deploy.md](stage-api-deploy.md), and the IAM matrix is in [Phase 1.3 permission matrix](#phase-13-permission-matrix).
