# GitHub Actions federation: the account's OIDC provider for token.actions.githubusercontent.com
# and the CI role that trusted workflows assume. No access key exists anywhere.
#
# The role can read only itself and the provider, so it can never widen its own trust or
# permissions. A change to either is made first in the console by the administrator, and the
# next plan must then show no change. See docs/github-oidc-runbook.md.
#
# Phase 1.3 adds the permissions that Terraform needs for the stage API (Lambda function, HTTP API,
# log group, and read access plus iam:PassRole for the execution role). They name exact resources
# and include no delete action. LAB-37 adds the ACM certificate and the custom domain of the API.
# Phase 1.4 (LAB-50) adds the CloudWatch alarms of the API, without actions and without delete.
# LAB-66 moves the permissions from one inline policy to seven managed policies, one per theme.

locals {
  github_oidc_host = "token.actions.githubusercontent.com"
  github_audience  = "sts.amazonaws.com"
}

data "aws_caller_identity" "current" {}

data "aws_partition" "current" {}

data "aws_region" "current" {}

resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://${local.github_oidc_host}"
  client_id_list = [local.github_audience]

  # AWS validates GitHub tokens against its own trusted root CAs, so no thumbprint is pinned.

  lifecycle {
    # Destroying the provider cuts every GitHub Actions workflow off from AWS. To stop managing it,
    # use a `removed` block with `destroy = false` (see docs/github-oidc-runbook.md).
    prevent_destroy = true
  }
}

data "aws_iam_policy_document" "trust" {
  statement {
    sid     = "GitHubActionsStageEnvironment"
    effect  = "Allow"
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }

    condition {
      test     = "StringEquals"
      variable = "${local.github_oidc_host}:aud"
      values   = [local.github_audience]
    }

    # Exact match: no other repository, branch, pull request or environment.
    condition {
      test     = "StringEquals"
      variable = "${local.github_oidc_host}:sub"
      values   = [var.github_subject]
    }
  }
}

resource "aws_iam_role" "ci" {
  name                 = var.role_name
  description          = "GitHub Actions role for trusted workflows of the stage environment."
  assume_role_policy   = data.aws_iam_policy_document.trust.json
  max_session_duration = var.max_session_duration

  lifecycle {
    # CI cannot recreate the identity it runs as. See the provider above.
    prevent_destroy = true
  }
}

locals {
  partition  = data.aws_partition.current.partition
  region     = data.aws_region.current.region
  account_id = data.aws_caller_identity.current.account_id

  state_bucket_arn = "arn:${local.partition}:s3:::${var.state_bucket_name}"

  # Migrator connection URL of the stage database, a SecureString that the maintainer creates
  # (phase 1.4, LAB-52; docs/neon-stage-runbook.md#database-roles). Only the migration step reads it.
  migration_url_parameter_arn = "arn:${local.partition}:ssm:${local.region}:${local.account_id}:parameter/certlab/stage/database/migration-url"

  # Resources of the stage API (phase 1.3). Names come from the caller; see
  # docs/github-oidc-runbook.md#phase-13-permission-matrix.
  api_execution_role_arn = "arn:${local.partition}:iam::${local.account_id}:role/${var.api_name}"
  api_function_arn       = "arn:${local.partition}:lambda:${local.region}:${local.account_id}:function:${var.api_name}"
  api_log_group_arn      = "arn:${local.partition}:logs:${local.region}:${local.account_id}:log-group:/aws/lambda/${var.api_name}"
  api_gateway_arn_prefix = "arn:${local.partition}:apigateway:${local.region}::"
  certificate_arn_prefix = "arn:${local.partition}:acm:${local.region}:${local.account_id}:certificate"
  api_domain_arn         = "${local.api_gateway_arn_prefix}/domainnames/${var.api_domain_name}"

  # Error alarms of the stage API (phase 1.4, LAB-50). The names are fixed in infra/envs/stage/alarms.tf.
  api_alarm_arn_prefix = "arn:${local.partition}:cloudwatch:${local.region}:${local.account_id}:alarm:${var.api_name}-"
}

# Seven customer managed policies, one per theme (LAB-66), all attached to the CI role only. No
# other role needs the same actions, resources and conditions, so none is shared. Statement IDs stay
# unique across them, and their union equals the former inline policy exactly
# (scripts/test/test-stage-ci-policy.sh).
data "aws_iam_policy_document" "state" {
  # STS allows this call without a policy. It is listed so the identity check is explicit.
  statement {
    sid       = "ReadCallerIdentity"
    effect    = "Allow"
    actions   = ["sts:GetCallerIdentity"]
    resources = ["*"]
  }

  # Terraform state: list the bucket only at the state key, read and write the state object.
  # Terraform tolerates AccessDenied when it lists other workspaces under the default prefix.
  statement {
    sid       = "ListStateKey"
    effect    = "Allow"
    actions   = ["s3:ListBucket"]
    resources = [local.state_bucket_arn]

    condition {
      test     = "StringEquals"
      variable = "s3:prefix"
      values   = [var.state_key]
    }
  }

  statement {
    sid       = "ReadWriteState"
    effect    = "Allow"
    actions   = ["s3:GetObject", "s3:PutObject"]
    resources = ["${local.state_bucket_arn}/${var.state_key}"]
  }

  # Native S3 lock file (`use_lockfile = true`).
  statement {
    sid       = "ManageStateLock"
    effect    = "Allow"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["${local.state_bucket_arn}/${var.state_key}.tflock"]
  }
}

data "aws_iam_policy_document" "migration" {
  # LAB-52. The migration step reads the migrator URL of the stage database, and nothing else in
  # SSM. Terraform does not read it. The parameter uses the AWS managed key aws/ssm, whose key policy
  # lets principals of the account decrypt through SSM, so there is no kms:Decrypt here. There is no
  # ssm:GetParameters or ssm:GetParametersByPath, and no access to the runtime URL.
  statement {
    sid       = "ReadMigrationDatabaseUrl"
    effect    = "Allow"
    actions   = ["ssm:GetParameter"]
    resources = [local.migration_url_parameter_arn]
  }
}

data "aws_iam_policy_document" "iam" {
  # Read-only access to the federation itself, so Terraform can import and refresh it.
  # There is no write action: the role cannot change its own trust or permissions.
  statement {
    sid    = "ReadOwnFederation"
    effect = "Allow"
    actions = [
      "iam:GetRole",
      "iam:GetRolePolicy",
      "iam:ListRolePolicies",
      "iam:ListAttachedRolePolicies",
      "iam:ListRoleTags",
      "iam:GetOpenIDConnectProvider",
      "iam:ListOpenIDConnectProviderTags",
    ]
    resources = [
      "arn:${data.aws_partition.current.partition}:iam::${data.aws_caller_identity.current.account_id}:role/${var.role_name}",
      aws_iam_openid_connect_provider.github.arn,
    ]
  }

  # The execution role is created in the console and only read here, never changed.
  statement {
    sid    = "ReadExecutionRole"
    effect = "Allow"
    actions = [
      "iam:GetRole",
      "iam:GetRolePolicy",
      "iam:ListRolePolicies",
      "iam:ListAttachedRolePolicies",
      "iam:ListRoleTags",
    ]
    resources = [local.api_execution_role_arn]
  }

  statement {
    sid       = "PassExecutionRoleToLambda"
    effect    = "Allow"
    actions   = ["iam:PassRole"]
    resources = [local.api_execution_role_arn]

    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["lambda.amazonaws.com"]
    }
  }
}

# Phase 1.3. No statement below has a delete action: the role cannot delete any of these
# resources, nor remove an invoke permission, a retention policy or an API Gateway tag.
data "aws_iam_policy_document" "lambda" {
  statement {
    sid    = "ManageApiLogGroup"
    effect = "Allow"
    actions = [
      "logs:ListTagsForResource",
      "logs:CreateLogGroup",
      "logs:PutRetentionPolicy",
      "logs:TagResource",
      "logs:UntagResource",
    ]
    resources = [local.api_log_group_arn, "${local.api_log_group_arn}:*"]
  }

  # logs:DescribeLogGroups defines no resource type, so it cannot be scoped by ARN.
  statement {
    sid       = "DescribeLogGroups"
    effect    = "Allow"
    actions   = ["logs:DescribeLogGroups"]
    resources = ["*"]
  }

  statement {
    sid    = "ReadApiFunction"
    effect = "Allow"
    actions = [
      "lambda:GetFunction",
      "lambda:GetFunctionConfiguration",
      "lambda:GetFunctionCodeSigningConfig",
      "lambda:ListVersionsByFunction",
      "lambda:GetPolicy",
      "lambda:ListTags",
    ]
    resources = [local.api_function_arn]
  }

  statement {
    sid    = "WriteApiFunction"
    effect = "Allow"
    actions = [
      "lambda:CreateFunction",
      "lambda:UpdateFunctionCode",
      "lambda:UpdateFunctionConfiguration",
      "lambda:TagResource",
      "lambda:UntagResource",
    ]
    resources = [local.api_function_arn]
  }

  # The source ARN that limits the invocation to GET /health is set on the Terraform resource.
  # IAM has no condition key for it.
  statement {
    sid       = "GrantApiGatewayInvoke"
    effect    = "Allow"
    actions   = ["lambda:AddPermission"]
    resources = [local.api_function_arn]

    condition {
      test     = "StringEquals"
      variable = "lambda:Principal"
      values   = ["apigateway.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "http_api" {
  # HTTP API IDs are generated by AWS, so the scope is the API Gateway v2 paths of the Region.
  statement {
    sid       = "ReadHttpApi"
    effect    = "Allow"
    actions   = ["apigateway:GET"]
    resources = ["${local.api_gateway_arn_prefix}/apis", "${local.api_gateway_arn_prefix}/apis/*"]
  }

  statement {
    sid       = "WriteHttpApi"
    effect    = "Allow"
    actions   = ["apigateway:POST", "apigateway:PUT", "apigateway:PATCH"]
    resources = ["${local.api_gateway_arn_prefix}/apis", "${local.api_gateway_arn_prefix}/apis/*"]
  }

  statement {
    sid       = "TagHttpApi"
    effect    = "Allow"
    actions   = ["apigateway:GET", "apigateway:POST", "apigateway:PUT"]
    resources = ["${local.api_gateway_arn_prefix}/tags/*"]
  }

  # CreateStage with tags is also authorized as apigateway:TagResource, which the Service
  # Authorization Reference does not list. See docs/github-oidc-runbook.md.
  statement {
    sid       = "TagHttpApiStageOnCreate"
    effect    = "Allow"
    actions   = ["apigateway:TagResource"]
    resources = ["${local.api_gateway_arn_prefix}/apis/*/stages"]
  }
}

data "aws_iam_policy_document" "api_domain" {
  # LAB-37, step 1. ACM defines no resource type for RequestCertificate, so the request keys limit
  # it instead: only the API domain, only DNS validation, only a non-exportable certificate, and
  # only in the stage Region. The Null check makes the domain key required, because ForAllValues
  # alone also matches a request without it.
  statement {
    sid       = "RequestApiCertificate"
    effect    = "Allow"
    actions   = ["acm:RequestCertificate"]
    resources = ["*"]

    condition {
      test     = "ForAllValues:StringEquals"
      variable = "acm:DomainNames"
      values   = [var.api_domain_name]
    }

    condition {
      test     = "Null"
      variable = "acm:DomainNames"
      values   = ["false"]
    }

    condition {
      test     = "StringEquals"
      variable = "acm:ValidationMethod"
      values   = ["DNS"]
    }

    condition {
      test     = "StringEquals"
      variable = "acm:Export"
      values   = ["DISABLED"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:RequestedRegion"
      values   = [local.region]
    }
  }

  # The certificate ID is generated by ACM, so it is unknown before the first apply. A request with
  # tags also needs acm:AddTagsToCertificate. There is no acm:DeleteCertificate and no
  # acm:RemoveTagsFromCertificate.
  statement {
    sid    = "ManageApiCertificate"
    effect = "Allow"
    actions = [
      "acm:DescribeCertificate",
      "acm:ListTagsForCertificate",
      "acm:AddTagsToCertificate",
    ]
    resources = ["${local.certificate_arn_prefix}/*"]
  }

  # LAB-37, step 3: the custom domain and its API mapping. Domain names are API Gateway resources
  # outside /apis, so they need their own paths. Reads and updates name the domain; only the mapping
  # ID is generated by AWS.
  statement {
    sid       = "ManageApiDomain"
    effect    = "Allow"
    actions   = ["apigateway:GET", "apigateway:PATCH"]
    resources = [local.api_domain_arn, "${local.api_domain_arn}/apimappings/*"]
  }

  statement {
    sid       = "CreateApiMapping"
    effect    = "Allow"
    actions   = ["apigateway:POST"]
    resources = ["${local.api_domain_arn}/apimappings"]
  }

  # CreateDomainName acts on the /domainnames collection, and its host name is in the request body,
  # so no ARN limits it to this domain. The request keys limit the endpoint type and TLS policy, and
  # a new domain still needs an ACM certificate, which the CI role can request only for this name.
  statement {
    sid       = "CreateApiDomain"
    effect    = "Allow"
    actions   = ["apigateway:POST"]
    resources = ["${local.api_gateway_arn_prefix}/domainnames"]

    # Both keys are multivalued (ArrayOfString), so they need ForAllValues. ForAllValues alone also
    # matches a request without the key, so the Null checks make both keys required.
    condition {
      test     = "ForAllValues:StringEquals"
      variable = "apigateway:Request/EndpointType"
      values   = ["REGIONAL"]
    }

    condition {
      test     = "ForAllValues:StringEquals"
      variable = "apigateway:Request/SecurityPolicy"
      values   = ["TLS_1_2"]
    }

    condition {
      test     = "Null"
      variable = "apigateway:Request/EndpointType"
      values   = ["false"]
    }

    condition {
      test     = "Null"
      variable = "apigateway:Request/SecurityPolicy"
      values   = ["false"]
    }
  }

  # The operation table of API Gateway V2 also lists PUT and the named action
  # apigateway:AddCertificateToDomain for CreateDomainName (and the latter for UpdateDomainName), and
  # creating with the provider default tags may be authorized as apigateway:TagResource, as for the
  # stage in LAB-33. None of them creates a domain on its own.
  statement {
    sid       = "CreateApiDomainWithCertificateAndTags"
    effect    = "Allow"
    actions   = ["apigateway:PUT", "apigateway:AddCertificateToDomain", "apigateway:TagResource"]
    resources = ["${local.api_gateway_arn_prefix}/domainnames", local.api_domain_arn]
  }
}

data "aws_iam_policy_document" "alarms" {
  # LAB-50. Metric alarms whose names start with "<api_name>-". There is no cloudwatch:DeleteAlarms.
  statement {
    sid    = "ReadApiAlarms"
    effect = "Allow"
    actions = [
      "cloudwatch:DescribeAlarms",
      "cloudwatch:ListTagsForResource",
    ]
    resources = ["${local.api_alarm_arn_prefix}*"]
  }

  # PutMetricAlarm creates and updates an alarm. cloudwatch:AlarmActions holds the actions of every
  # state (ALARM, OK, INSUFFICIENT_DATA) in the CloudWatch guide. The alarms have no actions, so the
  # key must be absent: CI can write an alarm that only changes state, never one that notifies or acts
  # elsewhere (SNS, EC2, Auto Scaling, Systems Manager). scripts/test/test-stage-ci-policy.sh checks this
  # statement on the rendered policy.
  statement {
    sid       = "WriteApiAlarms"
    effect    = "Allow"
    actions   = ["cloudwatch:PutMetricAlarm"]
    resources = ["${local.api_alarm_arn_prefix}*"]

    condition {
      test     = "Null"
      variable = "cloudwatch:AlarmActions"
      values   = ["true"]
    }
  }

  # PutMetricAlarm with the provider default tags also needs cloudwatch:TagResource.
  statement {
    sid    = "TagApiAlarms"
    effect = "Allow"
    actions = [
      "cloudwatch:TagResource",
      "cloudwatch:UntagResource",
    ]
    resources = ["${local.api_alarm_arn_prefix}*"]
  }
}

locals {
  # Name suffix of each managed policy and its document. The policy is named <role_name>-<suffix>.
  ci_policy_documents = {
    "state"      = data.aws_iam_policy_document.state.json
    "migration"  = data.aws_iam_policy_document.migration.json
    "iam"        = data.aws_iam_policy_document.iam.json
    "lambda"     = data.aws_iam_policy_document.lambda.json
    "http-api"   = data.aws_iam_policy_document.http_api.json
    "api-domain" = data.aws_iam_policy_document.api_domain.json
    "alarms"     = data.aws_iam_policy_document.alarms.json
  }
}

# The administrator creates and updates the managed policies in the console from the rendered
# documents, and Terraform adopts only their attachments (infra/envs/stage/imports.tf). Reading an
# attachment uses iam:ListAttachedRolePolicies on the role, which ReadOwnFederation already grants.
# Managing the policies themselves would need iam:GetPolicy and iam:GetPolicyVersion, which the CI
# role does not have, so their content is checked by commands/stage-oidc.md#verify-the-policy-in-the-console.
# The ARN is built from the name, so it is known at plan time (tests/imports-known.tftest.hcl).
resource "aws_iam_role_policy_attachment" "ci" {
  for_each = local.ci_policy_documents

  role       = aws_iam_role.ci.name
  policy_arn = "arn:${local.partition}:iam::${local.account_id}:policy/${var.role_name}-${each.key}"
}

# LAB-66. The former inline policy leaves the state without being deleted. The administrator removes
# it in the console only after the managed policies are attached and verified
# (commands/stage-oidc.md#split-the-inline-policy-lab-66).
removed {
  from = aws_iam_role_policy.ci

  lifecycle {
    destroy = false
  }
}
