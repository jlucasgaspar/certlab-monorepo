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

The inline policy grants only what Terraform needs to run `infra/envs/stage` today. The bullets below are the federation and the state; the phase 1.3 statements for the API (Lambda, HTTP API, log group and the execution role) are listed in the [matrix](#phase-13-permission-matrix) and are part of the same document:

- `sts:GetCallerIdentity`. STS allows it without a policy; it is listed to make the check explicit.
- `s3:ListBucket` on the state bucket, only with `s3:prefix` equal to `envs/stage/terraform.tfstate`.
- `s3:GetObject` and `s3:PutObject` on `envs/stage/terraform.tfstate`.
- `s3:GetObject`, `s3:PutObject` and `s3:DeleteObject` on `envs/stage/terraform.tfstate.tflock`, the native lock file.
- Read-only IAM actions on the role itself and on the OIDC provider (`iam:GetRole`, `iam:GetRolePolicy`, `iam:ListRolePolicies`, `iam:ListAttachedRolePolicies`, `iam:ListRoleTags`, `iam:GetOpenIDConnectProvider`, `iam:ListOpenIDConnectProviderTags`), so Terraform can import and refresh them.

Beyond the phase 1.3 matrix it grants nothing else: no access to the bootstrap state, no IAM write, no delete action on any API resource, and no CloudFront, application bucket, Route 53 or SSM permission. ACM and the API Gateway custom domain are limited to the LAB-37 statements for `api.stage.certlab.app`.

**The role cannot change its own trust or permissions.** It has no IAM write action. A role that could rewrite its own policy could grant itself administrator access from any workflow that reaches it. So every change to the trust policy, the inline policy, the tags or the provider follows this order:

1. A pull request changes `infra/modules/github-oidc`. Its description lists the new actions and resources and why the issue needs them.
2. After the review, and before the CI apply, the administrator applies the same document in the console with `certlab-stage-read-write` (see [Console creation](#console-creation-administrator-once)).
3. The `Stage Terraform` workflow plans with no change for the federation resources, then applies the rest.

A plan that wants to update the role, its policy or the provider means the console and the code differ. Do not apply it. Fix the console or the code first.

### Expanding the permissions

Each issue that introduces an AWS resource also widens this policy, in the same pull request, with only the actions and resource ARNs that resource needs. Rules:

- Name exact resource ARNs or name prefixes such as `stage-certlab-*`. `"Resource": "*"` needs a written justification in the pull request, for actions that do not support resource-level permissions.
- Use one statement per purpose, with a `Sid` that names it.
- CI creates no IAM role. A workload role, such as the Lambda execution role of phase 1.3, is created by the administrator in the console and adopted by Terraform. CI only reads it and receives `iam:PassRole` limited to its exact ARN and to the target service.
- Production gets its own role and its own decision in phase 3. This role never reaches `certlab-prod`.

### Phase 1.3 permission matrix

This is the permission contract of phase 1.3 for the API in stage. The deploy sequence, the deletion guard and the rest of the contract are in [stage-api-deploy.md](stage-api-deploy.md). The matrix names actions and ARN scopes; the JSON policy in [Console creation](#console-creation-administrator-once) is the one rendered by `infra/modules/github-oidc` after LAB-33 and LAB-37, and the maintainer applies it in the console before the first CI dispatch. LAB-37 adds the domain permissions in steps, one pull request per step ([domain sequence](stage-api-deploy.md#domain-sequence)). Step 1 (the ACM certificate) and step 3 (the API Gateway custom domain and its API mapping) are in the matrix. There is no Route 53 permission: all DNS stays on Cloudflare.

Rules for every statement:

- **No delete actions.** The CI role has no `lambda:DeleteFunction`, `lambda:RemovePermission`, `logs:DeleteLogGroup`, `logs:DeleteRetentionPolicy`, `apigateway:DELETE` or any other delete action for these resources, including sub-resources such as the invoke permission. The one delete action it keeps is `s3:DeleteObject` on the state lock file, which Terraform needs to release the lock. From LAB-34 on, plans with `delete` are blocked before the apply ([deletion guard](stage-api-deploy.md#deletion-guard)). The first deploy, in LAB-33, is the exception accepted by the maintainer on 2026-12-03: the maintainer checks `0 to destroy` and the CI role has no delete action.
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
| Log group `/aws/lambda/stage-certlab-api` | CI through Terraform | `ManageApiLogGroup` | `logs:ListTagsForResource` | `logs:CreateLogGroup`, `logs:PutRetentionPolicy`, `logs:TagResource`, `logs:UntagResource` | `arn:aws:logs:us-east-1:<account-id>:log-group:/aws/lambda/stage-certlab-api` and the same ARN with `:*`. |
| Log group lookup | CI through Terraform | `DescribeLogGroups` | `logs:DescribeLogGroups` | None | `Resource: "*"`, see the [justification](#wildcard-and-path-scope-justification). |
| Lambda function `stage-certlab-api` | CI through Terraform | `ReadApiFunction` | `lambda:GetFunction`, `lambda:GetFunctionConfiguration`, `lambda:GetFunctionCodeSigningConfig`, `lambda:ListVersionsByFunction`, `lambda:GetPolicy`, `lambda:ListTags` | None | `arn:aws:lambda:us-east-1:<account-id>:function:stage-certlab-api`. |
| Lambda function `stage-certlab-api` | CI through Terraform | `WriteApiFunction` | None | `lambda:CreateFunction`, `lambda:UpdateFunctionCode`, `lambda:UpdateFunctionConfiguration`, `lambda:TagResource`, `lambda:UntagResource` | Same function ARN. |
| Lambda invoke permission (`aws_lambda_permission`) | CI through Terraform | `GrantApiGatewayInvoke` | `lambda:GetPolicy` (in `ReadApiFunction`) | `lambda:AddPermission` | Same function ARN, condition `StringEquals` `lambda:Principal` = `apigateway.amazonaws.com`. The `source_arn` in the Terraform resource limits invocation to the route `GET /health`; IAM cannot enforce that value. |
| HTTP API, integration, route, stage, `$default` stage settings | CI through Terraform | `ReadHttpApi` | `apigateway:GET` | None | `arn:aws:apigateway:us-east-1::/apis` and `arn:aws:apigateway:us-east-1::/apis/*`. |
| HTTP API, integration, route, stage, `$default` stage settings | CI through Terraform | `WriteHttpApi` | None | `apigateway:POST`, `apigateway:PUT`, `apigateway:PATCH` | Same two paths. |
| HTTP API tags | CI through Terraform | `TagHttpApi` | `apigateway:GET` | `apigateway:POST`, `apigateway:PUT` | `arn:aws:apigateway:us-east-1::/tags/*`. `PATCH` on the tagged resource is in `WriteHttpApi`. |
| `$default` stage tags on create | CI through Terraform | `TagHttpApiStageOnCreate` | None | `apigateway:TagResource` | `arn:aws:apigateway:us-east-1::/apis/*/stages`. See [Stage tags on create](#stage-tags-on-create). |
| ACM certificate request for `api.stage.certlab.app` (LAB-37, step 1) | CI through Terraform | `RequestApiCertificate` | None | `acm:RequestCertificate` | `Resource: "*"` with conditions: `ForAllValues:StringEquals` `acm:DomainNames` = `api.stage.certlab.app`, `Null` `acm:DomainNames` = `false`, and `StringEquals` `acm:ValidationMethod` = `DNS`, `acm:Export` = `DISABLED` and `aws:RequestedRegion` = `us-east-1`. See the [justification](#wildcard-and-path-scope-justification). |
| ACM certificate of the API domain (LAB-37, step 1) | CI through Terraform | `ManageApiCertificate` | `acm:DescribeCertificate`, `acm:ListTagsForCertificate` | `acm:AddTagsToCertificate` | `arn:aws:acm:us-east-1:<account-id>:certificate/*`. The certificate ID is generated by ACM. No `acm:DeleteCertificate` and no `acm:RemoveTagsFromCertificate`. |
| Custom domain `api.stage.certlab.app` and its API mapping (LAB-37, step 3) | CI through Terraform | `ManageApiDomain` | `apigateway:GET` | `apigateway:PATCH` | `arn:aws:apigateway:us-east-1::/domainnames/api.stage.certlab.app` and `arn:aws:apigateway:us-east-1::/domainnames/api.stage.certlab.app/apimappings/*`. The mapping ID is generated by AWS. No `apigateway:DELETE`. |
| API mapping create (LAB-37, step 3) | CI through Terraform | `CreateApiMapping` | None | `apigateway:POST` | `arn:aws:apigateway:us-east-1::/domainnames/api.stage.certlab.app/apimappings`. |
| Custom domain create (LAB-37, step 3) | CI through Terraform | `CreateApiDomain` | None | `apigateway:POST` | `arn:aws:apigateway:us-east-1::/domainnames`, conditions `ForAllValues:StringEquals` `apigateway:Request/EndpointType` = `REGIONAL` and `apigateway:Request/SecurityPolicy` = `TLS_1_2`, and `Null` = `false` for both keys, because both are multivalued (`ArrayOfString`) and `ForAllValues` alone matches a request without the key. See [Custom domain on create](#custom-domain-on-create) for the residual scope. |
| Custom domain create, extra actions (LAB-37, step 3) | CI through Terraform | `CreateApiDomainWithCertificateAndTags` | None | `apigateway:PUT`, `apigateway:AddCertificateToDomain`, `apigateway:TagResource` | `arn:aws:apigateway:us-east-1::/domainnames` and `arn:aws:apigateway:us-east-1::/domainnames/api.stage.certlab.app`. See [Custom domain on create](#custom-domain-on-create). |

The HTTP API permissions use HTTP verbs over path ARNs, not Lambda-style action names: `GET` reads, `POST` creates, `PUT` and `PATCH` update, `DELETE` removes. Without `apigateway:DELETE`, Terraform can create and update the HTTP API, but it cannot delete it, and it cannot remove a tag from an API Gateway resource, because the documented mapping of `UntagResource` is `apigateway:DELETE` together with `apigateway:PATCH`. Removing a tag from an HTTP API resource appears in the plan as an in-place `update`, so the deletion guard does not block it and the apply would fail with `AccessDenied`. The maintainer removes that tag in the console before the apply. `apigateway:DELETE` is not granted, not even limited to `/tags/*`. Removing a tag from the Lambda function or the log group is an in-place change, so `lambda:UntagResource` and `logs:UntagResource` are included. Removing the retention of the log group is the same case as the API Gateway tag: an in-place update that fails with `AccessDenied`, because the CI role has no `logs:DeleteRetentionPolicy`.

**Rule for read actions discovered later (LAB-33).** The matrix lists the read actions the maintainer approved. The pull request of LAB-33 does not add any other read action speculatively (for example `lambda:GetFunctionRecursionConfig`). On the first plan no new resource exists yet, so a missing read action usually surfaces during the apply, right after a create succeeded, and can leave a created resource that is tainted or missing from the state. If an `AccessDenied` appears during the apply, stop. The fix is a new pull request that adds that one action, with its justification and the exact resource scope, never a wildcard; the maintainer widens the policy in the console first. On the next plan, check what Terraform proposes for the created resource: a replacement (it is tainted) or a create of a name that already exists (it needs an `import` block). The CI role cannot delete, so never delete the resource in the console without a decision from the maintainer.

Before the first apply, LAB-33 checks in the pinned provider code the read actions that create and update use (for example the waiters after create), and adds any that are missing in the same pull request. Only for the refresh, a read action discovered by an `AccessDenied` is added by the pull request that finds it, with the new action and its justification, never as a wildcard. LAB-33 verifies the whole matrix in practice with the first plan and apply.

#### Condition-key support per action

Source: [Service Authorization Reference](https://docs.aws.amazon.com/service-authorization/latest/reference/reference.html) pages for [API Gateway V2](https://docs.aws.amazon.com/service-authorization/latest/reference/list_apigatewayv2.html) (service prefix `apigateway`), [Lambda](https://docs.aws.amazon.com/service-authorization/latest/reference/list_lambda.html), [CloudWatch Logs](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazoncloudwatchlogs.html) and [IAM](https://docs.aws.amazon.com/service-authorization/latest/reference/list_iam.html), read on 2026-12-03, and [ACM](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awscertificatemanager.html), read on 2026-12-14, and [API Gateway](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonapigatewaymanagement.html) for domain names, read on 2026-12-15 (LAB-37). A condition key that an action does not support restricts nothing and can deny the call, so this table records only what the pages state.

| Service and action | Resource type | `aws:ResourceTag` | `aws:RequestTag` and `aws:TagKeys` | Other keys that apply | Decision |
|---|---|---|---|---|---|
| `apigateway:GET` | Api, Apis, Stage, Stages, Route, Routes, Integration, Integrations, Deployment, Deployments | Listed on every one | Not listed | Request keys such as `ApiName` and `DisableExecuteApiEndpoint` on Api and Apis | Path scope only. See below. |
| `apigateway:POST` (CreateApi, CreateStage, CreateRoute, CreateIntegration, CreateDeployment, TagResource) | Apis, Stages, Routes, Integrations, Deployments | Listed | Listed | Request keys such as `ApiName`, `StageName`, `RouteAuthorizationType` | Path scope only. |
| `apigateway:PATCH` (UpdateApi, UpdateStage, UpdateRoute, UpdateIntegration, TagResource, UntagResource) | Api, Stage, Route, Integration, Deployment | Listed | Listed | As above | Path scope only. |
| `apigateway:PUT` (CreateStage, TagResource) | The page lists Api, Apis and IntegrationResponse | Listed on those types | Listed on those types | As above | Path scope only. The page does not list a Stage or tags resource type for `PUT`, although the operation table maps `CreateStage` and `TagResource` to `PUT`; the support for those calls is **unclear**. |
| `apigateway:DELETE` | Many types | Listed | Listed | | Not granted. |
| API Gateway tag paths `/tags/*` | The reference defines no tag resource type. The [API Gateway developer guide](https://docs.aws.amazon.com/apigateway/latest/developerguide/apigateway-tagging-iam-policy.html) documents `arn:aws:apigateway:*::/tags/*` | Not stated | Not stated | | Path scope only. |
| `lambda:CreateFunction` | function | Listed | Listed | `lambda:CodeSigningConfigArn`, `lambda:Layer`, `lambda:SecurityGroupIds`, `lambda:SubnetIds`, `lambda:VpcIds` | Exact function ARN. No tag condition needed. |
| `lambda:UpdateFunctionCode`, `lambda:UpdateFunctionConfiguration` | function | Listed | Not listed | `lambda:Layer`, VPC keys on `UpdateFunctionConfiguration` | Exact function ARN. |
| `lambda:GetFunction`, `GetFunctionConfiguration`, `GetFunctionCodeSigningConfig`, `ListVersionsByFunction`, `GetPolicy`, `ListTags` | function | Listed | Not listed | None | Exact function ARN. |
| `lambda:TagResource` | function and other types | Listed | Listed | None | Exact function ARN. |
| `lambda:UntagResource` | function and other types | Listed | `aws:TagKeys` listed; `aws:RequestTag` not listed | None | Exact function ARN. |
| `lambda:AddPermission` | function | Listed | Not listed | `lambda:Principal`, `lambda:FunctionUrlAuthType` | Exact function ARN plus `lambda:Principal`. No key exists for the source ARN. |
| `lambda:RemovePermission`, `lambda:DeleteFunction` | function | Listed | Not listed | | Not granted. |
| `logs:CreateLogGroup` | log-group | Listed | Listed | None | Exact log group ARN. |
| `logs:PutRetentionPolicy`, `logs:ListTagsForResource` | log-group (among other types) | Listed | Not listed | None | Exact log group ARN. |
| `logs:TagResource`, `logs:UntagResource` | log-group (among other types) | Listed | `TagResource`: both listed. `UntagResource`: `aws:TagKeys` only | None | Exact log group ARN. |
| `logs:DescribeLogGroups` | **None defined** | Not applicable | Not applicable | None | `Resource: "*"`. |
| `logs:CreateLogStream`, `logs:PutLogEvents` | log-stream | Listed | Not listed | None | Log group ARN with `:*`, in the execution role. |
| `iam:GetRole`, `GetRolePolicy`, `ListRolePolicies`, `ListAttachedRolePolicies`, `ListRoleTags` | role | Listed, with `iam:ResourceTag` on the same actions | Not listed | `iam:PermissionsBoundary` and `iam:RoleTemplateARN` on `GetRole` | Exact role ARN. |
| `iam:PassRole` | role | Listed, with `iam:ResourceTag` | Not listed | `iam:PassedToService`, `iam:AssociatedResourceArn` | Exact role ARN plus `iam:PassedToService`. |
| `acm:RequestCertificate` | **None defined** | Not applicable | Listed | `acm:DomainNames`, `acm:ValidationMethod`, `acm:Export`, `acm:KeyAlgorithm`, `acm:CertificateAuthority`, `acm:CertificateKeyPairOrigin`, `acm:CertificateTransparencyLogging` | `Resource: "*"` plus `acm:DomainNames`, `acm:ValidationMethod`, `acm:Export` and the global key `aws:RequestedRegion`. The page states no default for `acm:Export` when the key is absent, so the code sets `options { export = "DISABLED" }` and the request always carries it. |
| `acm:DescribeCertificate`, `acm:ListTagsForCertificate` | certificate | Listed | Not listed | None | `certificate/*`. |
| `acm:AddTagsToCertificate` | certificate | Listed | Listed | `acm:CertificateKeyPairOrigin` | `certificate/*`. |
| `apigateway:GET`, `POST`, `PUT`, `PATCH` on domain names and API mappings | DomainName, DomainNames, ApiMapping, ApiMappings | Listed | Listed on ApiMapping and ApiMappings | `apigateway:Request/EndpointType`, `apigateway:Request/SecurityPolicy` (DomainName and DomainNames) and mTLS keys | Exact domain and its mappings for reads and updates. `POST` on the `DomainNames` collection with `apigateway:Request/EndpointType` and `apigateway:Request/SecurityPolicy`. |
| `apigateway:AddCertificateToDomain` | DomainName | Not stated | Not stated | `apigateway:Request/EndpointType`, `apigateway:Request/SecurityPolicy`, mTLS keys | Exact domain and the `/domainnames` collection. See [Custom domain on create](#custom-domain-on-create). |
| `apigateway:UpdateDomainNamePolicy` | DomainNames, PrivateDomainName | | | | Not granted. It sets the invoke policy of private custom domains, and this domain is regional. |

For API Gateway, no statement uses a tag condition, for these reasons:

- A `POST` that creates an HTTP API, stage, route or integration has no resource ID before it succeeds, so an ARN with an ID cannot name it in advance.
- The pages list `aws:ResourceTag` on the child types (stage, route, integration), but do not say that a child inherits the tags of its API. A condition that relies on inheritance could deny every call, so the contract does not depend on it.
- The tag paths and the `PUT` rows are unclear, as shown above.
- The scope is therefore the paths `/apis`, `/apis/*` and `/tags/*` in `us-east-1`. The residual effect is that the CI role can write any HTTP or WebSocket API (API Gateway v2) of the account in that Region. In `certlab-stage` the stage API is the only one, and tag conditions can be added later if another one appears and LAB-33 proves them in practice.

#### Stage tags on create

The first apply of LAB-33 (2026-12-11) failed on `aws_apigatewayv2_stage.default` with `AccessDeniedException: ... is not authorized to perform: apigateway:TagResource on resource: arn:aws:apigateway:us-east-1::/apis/<api-id>/stages`. `CreateStage` itself is allowed by `WriteHttpApi`, but the call carries the provider default tags, and API Gateway authorizes them as the named action `apigateway:TagResource`. The stage was not created; the [rule above](#phase-13-permission-matrix) for an `AccessDenied` during the apply applies.

- The Service Authorization Reference does not list `apigateway:TagResource` (it maps tagging to HTTP verbs), so IAM policy validation may warn that the action is unknown. That warning is expected.
- Scope: only `apigateway:TagResource`, only on `/apis/*/stages` in `us-east-1`. The wildcard keeps the API ID out of this public repository ([stage-api-deploy.md](stage-api-deploy.md) masks and redacts it), and a replaced API gets a new ID. No `UntagResource`.
- It covers creating the stage only. A later tag change on the existing stage targets `/apis/<api-id>/stages/$default`, which this scope does not match. That case is not granted in advance: if a plan shows a tag update on the stage and the apply is denied, a new pull request follows the same rule.
- Removing the tags from the stage is not an option: the provider `default_tags` put the [standard tags](stage-bootstrap.md#naming-and-tags) on every taggable resource.

#### Custom domain on create

**Residual scope.** `CreateDomainName` is a `POST` on the `/domainnames` collection, and the host name is in the request body, so no ARN limits it to `api.stage.certlab.app`. `CreateApiDomain` requires a regional endpoint and `TLS_1_2`, and denies a request without either key. A new domain name also needs an ACM certificate for that name in the account, and the CI role can request one only for `api.stage.certlab.app`. The CI role cannot list domain names (no `GET` on the collection) and cannot delete any. If a request key turns out absent from the call, the apply fails before the domain exists, and a follow-up pull request adjusts it.

Granted in advance for step 3 of LAB-37, because each failed apply costs a pull request, a console change and a merge:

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

## Console creation (administrator, once)

CI cannot create the identity it runs as, so the administrator creates the provider and the role once in the console with `certlab-stage-read-write` on `certlab-stage`, as `admin` (the exception in [stage-bootstrap.md](stage-bootstrap.md#human-access-and-root)). No CLI profile is used. Terraform then adopts both through `import` blocks in `infra/envs/stage/imports.tf`.

Every value must match the Terraform code exactly, because the role cannot correct a difference later.

1. **IAM → Identity providers → Add provider.** Type OpenID Connect, provider URL `https://token.actions.githubusercontent.com`, audience `sts.amazonaws.com`. Add the four tags below. If a provider for that URL already exists, do not create a second one: check its audience and tags and fix them in place.
2. **IAM → Roles → Create role → Custom trust policy.** Paste the trust policy below with the real account ID. Skip the permission step. Name `stage-certlab-ci-deploy`, description `GitHub Actions role for trusted workflows of the stage environment.`, path `/`, maximum session duration 1 hour. Add the four tags below.
3. **The role → Add permissions → Create inline policy → JSON.** Paste the permission policy below with the real account ID and bucket name. Name it `stage-certlab-ci-deploy`.

Tags on the provider and the role (the provider `default_tags`):

| Key | Value |
|---|---|
| `project` | `certlab` |
| `environment` | `stage` |
| `managed-by` | `terraform` |
| `owner` | `certlab-maintainer` |

Trust policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "GitHubActionsStageEnvironment",
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::<account-id>:oidc-provider/token.actions.githubusercontent.com"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": "repo:jlucasgaspar@40281568/certlab-monorepo@1473495363:environment:stage"
        }
      }
    }
  ]
}
```

Permission policy. This is the document rendered by `infra/modules/github-oidc` with the phase 1.3 statements (LAB-33) and the domain statements of LAB-37 (`RequestApiCertificate`, `ManageApiCertificate`, `ManageApiDomain`, `CreateApiMapping`, `CreateApiDomain` and `CreateApiDomainWithCertificateAndTags`); the first five statements are unchanged. Paste it as it is. The provider compares policy documents semantically, so the order of statements and actions is not significant, but the console policy must have the same set of statements, actions, resources and conditions as what Terraform renders, or the first plan shows an update that the CI role cannot apply:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ReadCallerIdentity",
      "Effect": "Allow",
      "Action": "sts:GetCallerIdentity",
      "Resource": "*"
    },
    {
      "Sid": "ListStateKey",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::<state-bucket>",
      "Condition": {
        "StringEquals": {
          "s3:prefix": "envs/stage/terraform.tfstate"
        }
      }
    },
    {
      "Sid": "ReadWriteState",
      "Effect": "Allow",
      "Action": [
        "s3:PutObject",
        "s3:GetObject"
      ],
      "Resource": "arn:aws:s3:::<state-bucket>/envs/stage/terraform.tfstate"
    },
    {
      "Sid": "ManageStateLock",
      "Effect": "Allow",
      "Action": [
        "s3:PutObject",
        "s3:GetObject",
        "s3:DeleteObject"
      ],
      "Resource": "arn:aws:s3:::<state-bucket>/envs/stage/terraform.tfstate.tflock"
    },
    {
      "Sid": "ReadOwnFederation",
      "Effect": "Allow",
      "Action": [
        "iam:ListRoleTags",
        "iam:ListRolePolicies",
        "iam:ListOpenIDConnectProviderTags",
        "iam:ListAttachedRolePolicies",
        "iam:GetRolePolicy",
        "iam:GetRole",
        "iam:GetOpenIDConnectProvider"
      ],
      "Resource": [
        "arn:aws:iam::<account-id>:role/stage-certlab-ci-deploy",
        "arn:aws:iam::<account-id>:oidc-provider/token.actions.githubusercontent.com"
      ]
    },
    {
      "Sid": "ReadExecutionRole",
      "Effect": "Allow",
      "Action": [
        "iam:ListRoleTags",
        "iam:ListRolePolicies",
        "iam:ListAttachedRolePolicies",
        "iam:GetRolePolicy",
        "iam:GetRole"
      ],
      "Resource": "arn:aws:iam::<account-id>:role/stage-certlab-api"
    },
    {
      "Sid": "PassExecutionRoleToLambda",
      "Effect": "Allow",
      "Action": "iam:PassRole",
      "Resource": "arn:aws:iam::<account-id>:role/stage-certlab-api",
      "Condition": {
        "StringEquals": {
          "iam:PassedToService": "lambda.amazonaws.com"
        }
      }
    },
    {
      "Sid": "ManageApiLogGroup",
      "Effect": "Allow",
      "Action": [
        "logs:UntagResource",
        "logs:TagResource",
        "logs:PutRetentionPolicy",
        "logs:ListTagsForResource",
        "logs:CreateLogGroup"
      ],
      "Resource": [
        "arn:aws:logs:us-east-1:<account-id>:log-group:/aws/lambda/stage-certlab-api:*",
        "arn:aws:logs:us-east-1:<account-id>:log-group:/aws/lambda/stage-certlab-api"
      ]
    },
    {
      "Sid": "DescribeLogGroups",
      "Effect": "Allow",
      "Action": "logs:DescribeLogGroups",
      "Resource": "*"
    },
    {
      "Sid": "ReadApiFunction",
      "Effect": "Allow",
      "Action": [
        "lambda:ListVersionsByFunction",
        "lambda:ListTags",
        "lambda:GetPolicy",
        "lambda:GetFunctionConfiguration",
        "lambda:GetFunctionCodeSigningConfig",
        "lambda:GetFunction"
      ],
      "Resource": "arn:aws:lambda:us-east-1:<account-id>:function:stage-certlab-api"
    },
    {
      "Sid": "WriteApiFunction",
      "Effect": "Allow",
      "Action": [
        "lambda:UpdateFunctionConfiguration",
        "lambda:UpdateFunctionCode",
        "lambda:UntagResource",
        "lambda:TagResource",
        "lambda:CreateFunction"
      ],
      "Resource": "arn:aws:lambda:us-east-1:<account-id>:function:stage-certlab-api"
    },
    {
      "Sid": "GrantApiGatewayInvoke",
      "Effect": "Allow",
      "Action": "lambda:AddPermission",
      "Resource": "arn:aws:lambda:us-east-1:<account-id>:function:stage-certlab-api",
      "Condition": {
        "StringEquals": {
          "lambda:Principal": "apigateway.amazonaws.com"
        }
      }
    },
    {
      "Sid": "ReadHttpApi",
      "Effect": "Allow",
      "Action": "apigateway:GET",
      "Resource": [
        "arn:aws:apigateway:us-east-1::/apis/*",
        "arn:aws:apigateway:us-east-1::/apis"
      ]
    },
    {
      "Sid": "WriteHttpApi",
      "Effect": "Allow",
      "Action": [
        "apigateway:PUT",
        "apigateway:POST",
        "apigateway:PATCH"
      ],
      "Resource": [
        "arn:aws:apigateway:us-east-1::/apis/*",
        "arn:aws:apigateway:us-east-1::/apis"
      ]
    },
    {
      "Sid": "TagHttpApi",
      "Effect": "Allow",
      "Action": [
        "apigateway:PUT",
        "apigateway:POST",
        "apigateway:GET"
      ],
      "Resource": "arn:aws:apigateway:us-east-1::/tags/*"
    },
    {
      "Sid": "TagHttpApiStageOnCreate",
      "Effect": "Allow",
      "Action": "apigateway:TagResource",
      "Resource": "arn:aws:apigateway:us-east-1::/apis/*/stages"
    },
    {
      "Sid": "RequestApiCertificate",
      "Effect": "Allow",
      "Action": "acm:RequestCertificate",
      "Resource": "*",
      "Condition": {
        "ForAllValues:StringEquals": {
          "acm:DomainNames": "api.stage.certlab.app"
        },
        "Null": {
          "acm:DomainNames": "false"
        },
        "StringEquals": {
          "acm:ValidationMethod": "DNS",
          "acm:Export": "DISABLED",
          "aws:RequestedRegion": "us-east-1"
        }
      }
    },
    {
      "Sid": "ManageApiCertificate",
      "Effect": "Allow",
      "Action": [
        "acm:ListTagsForCertificate",
        "acm:DescribeCertificate",
        "acm:AddTagsToCertificate"
      ],
      "Resource": "arn:aws:acm:us-east-1:<account-id>:certificate/*"
    },
    {
      "Sid": "ManageApiDomain",
      "Effect": "Allow",
      "Action": [
        "apigateway:PATCH",
        "apigateway:GET"
      ],
      "Resource": [
        "arn:aws:apigateway:us-east-1::/domainnames/api.stage.certlab.app/apimappings/*",
        "arn:aws:apigateway:us-east-1::/domainnames/api.stage.certlab.app"
      ]
    },
    {
      "Sid": "CreateApiMapping",
      "Effect": "Allow",
      "Action": "apigateway:POST",
      "Resource": "arn:aws:apigateway:us-east-1::/domainnames/api.stage.certlab.app/apimappings"
    },
    {
      "Sid": "CreateApiDomain",
      "Effect": "Allow",
      "Action": "apigateway:POST",
      "Resource": "arn:aws:apigateway:us-east-1::/domainnames",
      "Condition": {
        "ForAllValues:StringEquals": {
          "apigateway:Request/EndpointType": "REGIONAL",
          "apigateway:Request/SecurityPolicy": "TLS_1_2"
        },
        "Null": {
          "apigateway:Request/EndpointType": "false",
          "apigateway:Request/SecurityPolicy": "false"
        }
      }
    },
    {
      "Sid": "CreateApiDomainWithCertificateAndTags",
      "Effect": "Allow",
      "Action": [
        "apigateway:TagResource",
        "apigateway:PUT",
        "apigateway:AddCertificateToDomain"
      ],
      "Resource": [
        "arn:aws:apigateway:us-east-1::/domainnames/api.stage.certlab.app",
        "arn:aws:apigateway:us-east-1::/domainnames"
      ]
    }
  ]
}
```

Attach no managed policy to the role. Until the adoption below has run, these pieces are unmanaged.

## GitHub configuration (maintainer, once)

1. **Settings → Environments → New environment** `stage`. Under **Deployment branches and tags**, choose **Selected branches and tags** and add only `main`. Do not allow administrators to bypass the protection rules.
2. In the environment, add the secrets `AWS_ROLE_ARN`, `AWS_ACCOUNT_ID` and `TF_STATE_BUCKET`, and the variable `AWS_REGION` = `us-east-1`. Paste values at the prompt (for example `gh secret set AWS_ROLE_ARN --env stage`) so they stay out of shell history.
3. **Settings → Actions → General → Allow specified actions**: add `aws-actions/configure-aws-credentials@*`. SHA pinning stays enforced.
4. Confirm there is no `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` or similar secret or variable at repository or environment level: `gh secret list`, `gh secret list --env stage`, `gh variable list` and `gh variable list --env stage` print names only.

## Adoption and smoke test (maintainer)

Run these from the **Actions** tab, on `main`, after the pull request that adds the workflows is merged.

1. Run **AWS OIDC smoke test**. It must end with `OIDC smoke test passed: stage-certlab-ci-deploy/github-<run-id>-<attempt>`.
2. Run **Stage Terraform** with `apply` unchecked. Read the plan. It must show exactly three imports (the provider, the role and its inline policy) and `0 to add, 0 to change, 0 to destroy`. Any change means the console differs from the code: fix it and plan again.
3. Run **Stage Terraform** with `apply` checked. Its plan must match the one reviewed in step 2, and the apply writes the three resources into the stage state.
4. Run **Stage Terraform** with `apply` unchecked again. It must report no changes and no imports.
5. Record in the issue only the date, the run status and that the plan matched. Never paste a log that shows an unmasked identifier.

An agent then verifies read-only with `certlab-stage-read`: the provider and its audience, the role trust policy, the inline policy, the absence of attached managed policies, the session duration and the tags. Agents never run the workflows.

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

Before the first apply of phase 1.3, LAB-45 must be done: the OIDC smoke workflow and a `Stage Terraform` dispatch without apply, both on the `main` with the corrected subject, must show no change to the federation resources. Those prerequisite dispatches are separate from the plan-only and apply dispatches of LAB-33 (see [First deploy sequence](stage-api-deploy.md#first-deploy-sequence)).

Phase 1.3 extends `Stage Terraform` without changing the identity rules: pull requests never receive AWS credentials and never declare `environment: stage`, the `stage` environment runs only from `main`, and the CI role cannot change its own trust or policy. The full contract (artifact, deletion guard, first deploy sequence, rollback, HTTP contract) is in [stage-api-deploy.md](stage-api-deploy.md), and the IAM matrix is in [Phase 1.3 permission matrix](#phase-13-permission-matrix).
