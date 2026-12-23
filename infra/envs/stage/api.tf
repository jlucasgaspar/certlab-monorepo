# The stage API: a Lambda function behind an HTTP API (API Gateway v2) with the routes of
# docs/auth-contract.md: GET /health and, for auth, ANY /auth/{proxy+}, GET /v1/me and OPTIONS /v1/me.
# The contract is in docs/stage-api-deploy.md and the IAM matrix in docs/github-oidc-runbook.md.

data "aws_caller_identity" "current" {}

data "aws_partition" "current" {}

data "aws_region" "current" {}

locals {
  api_name = "stage-certlab-api"

  # Built from names, not from aws_cloudwatch_log_group.api.arn. The execution role policy is
  # imported, and CI cannot update it, so it must be known at the first plan, when the log group
  # does not exist yet. infra/envs/stage/tests/imports-known.tftest.hcl guards this.
  api_log_group_arn = "arn:${data.aws_partition.current.partition}:logs:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:log-group:/aws/lambda/${local.api_name}"

  # ARN prefix of the SSM parameters below; a parameter name starts with `/`.
  ssm_parameter_arn_prefix = "arn:${data.aws_partition.current.partition}:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter"

  # Runtime connection URL of the stage database, a SecureString that the maintainer creates (phase
  # 1.4, LAB-52; docs/neon-stage-runbook.md#database-roles). Built from names for the same reason.
  runtime_url_parameter_name = "/certlab/stage/database/runtime-url"
  runtime_url_parameter_arn  = "${local.ssm_parameter_arn_prefix}${local.runtime_url_parameter_name}"

  # Better Auth secret of stage, a SecureString that the maintainer creates and rotates (LAB-54;
  # docs/auth-contract.md#roll-back). Built from names for the same reason.
  auth_secret_parameter_name = "/certlab/stage/auth/secret"
  auth_secret_parameter_arn  = "${local.ssm_parameter_arn_prefix}${local.auth_secret_parameter_name}"

  # Client ID and secret of each stage OAuth app, SecureStrings that the maintainer creates
  # (LAB-59, LAB-60; docs/auth-contract.md#credentials-per-consumer), keyed by the setting the function
  # reads. The function gets each name in `<SETTING>_PARAMETER`. Built from names for the same reason.
  oauth_credential_parameter_names = {
    GOOGLE_CLIENT_ID     = "/certlab/stage/auth/google-client-id"
    GOOGLE_CLIENT_SECRET = "/certlab/stage/auth/google-client-secret"
    GITHUB_CLIENT_ID     = "/certlab/stage/auth/github-client-id"
    GITHUB_CLIENT_SECRET = "/certlab/stage/auth/github-client-secret"
  }
  oauth_credential_parameter_arns = [
    for name in values(local.oauth_credential_parameter_names) : "${local.ssm_parameter_arn_prefix}${name}"
  ]

  # Sending-only Resend API key of stage, a SecureString that the maintainer creates (LAB-78,
  # decision D7; commands/stage-auth-email.md). The function gets its name in
  # RESEND_API_KEY_PARAMETER. Built from names for the same reason.
  email_api_key_parameter_name = "/certlab/stage/auth/resend-api-key"
  email_api_key_parameter_arn  = "${local.ssm_parameter_arn_prefix}${local.email_api_key_parameter_name}"

  # Sender of the auth emails, on the domain verified in Resend (decision D7). The SES identity of the
  # same domain (LAB-57) stays until the final pull request of LAB-78 removes the SES permission
  # below, so a revert can still send through SES during the transition. Built from names for the
  # same reason as the ARNs above.
  email_identity     = "stage.certlab.app"
  email_identity_arn = "arn:${data.aws_partition.current.partition}:ses:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:identity/${local.email_identity}"
  # In the sandbox, SES also authorizes the identity of the verified recipient: every email address
  # identity of this account and region, never a written address.
  email_recipient_identity_arns = "arn:${data.aws_partition.current.partition}:ses:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:identity/*@*"
  email_sender                  = "no-reply@${local.email_identity}"

  # Non-secret auth settings of the function (docs/auth-contract.md#configuration-per-environment).
  # The function reads them at cold start; secrets stay in SSM and only their names are here.
  api_environment = merge(
    {
      AUTH_ENABLED         = tostring(var.auth_enabled)
      AUTH_SECRET_VERSION  = tostring(var.auth_secret_version)
      AUTH_BASE_URL        = "https://${local.api_domain_name}"
      AUTH_TRUSTED_ORIGINS = "https://stage.certlab.app"
      AUTH_COOKIE_PREFIX   = "certlab-stage"
      AUTH_SECURE_COOKIES  = "true"
      # Open sign-up in stage, accepted by the maintainer (decision D3, docs/auth-contract.md).
      AUTH_REQUIRE_INVITE      = "false"
      AUTH_SECRET_PARAMETER    = local.auth_secret_parameter_name
      DATABASE_URL_PARAMETER   = local.runtime_url_parameter_name
      EMAIL_FROM               = local.email_sender
      RESEND_API_KEY_PARAMETER = local.email_api_key_parameter_name
    },
    { for setting, name in local.oauth_credential_parameter_names : "${setting}_PARAMETER" => name },
  )

  # Built by `pnpm --filter @certlab/api package:lambda` in the same workflow run, before the plan.
  # The zip is never committed. The path and its hash are not read when the configuration is only
  # validated, because they come from a variable (see lambda_package_path in variables.tf).
  lambda_package_hash = filebase64sha256(var.lambda_package_path)
}

# The execution role is created by the maintainer in the console and adopted by `import` blocks
# (see imports.tf). CI can read it and pass it to Lambda, and cannot change it, so any difference
# between this code and the console shows up as drift in the plan and must not be applied.

data "aws_iam_policy_document" "api_execution_trust" {
  # No Sid, to match the trust policy that the console creates for the Lambda use case.
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "api_execution" {
  name               = local.api_name
  description        = "Execution role of the stage Certlab API Lambda function."
  assume_role_policy = data.aws_iam_policy_document.api_execution_trust.json

  lifecycle {
    # CI cannot delete IAM roles, and a replacement would need the console. See docs/stage-api-deploy.md.
    prevent_destroy = true
  }
}

# Writes only to the log group of this function. There is no logs:CreateLogGroup, so Lambda cannot
# create an unmanaged log group without retention.
data "aws_iam_policy_document" "api_execution" {
  statement {
    sid       = "WriteFunctionLogs"
    effect    = "Allow"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${local.api_log_group_arn}:*"]
  }

  # LAB-52. The function reads the runtime URL of the stage database and no other parameter. The
  # parameter uses the AWS managed key aws/ssm, whose key policy lets principals of the account
  # decrypt through SSM, so there is no kms:Decrypt here.
  statement {
    sid       = "ReadRuntimeDatabaseUrl"
    effect    = "Allow"
    actions   = ["ssm:GetParameter"]
    resources = [local.runtime_url_parameter_arn]
  }

  # LAB-54. The Better Auth secret of stage, read at cold start when AUTH_ENABLED is true. Same key
  # as above, so no kms:Decrypt either.
  statement {
    sid       = "ReadAuthSecret"
    effect    = "Allow"
    actions   = ["ssm:GetParameter"]
    resources = [local.auth_secret_parameter_arn]
  }

  # LAB-59. The client ID and secret of each stage OAuth app, read at cold start when AUTH_ENABLED
  # is true. Same key as above, so no kms:Decrypt either.
  statement {
    sid       = "ReadOAuthCredentials"
    effect    = "Allow"
    actions   = ["ssm:GetParameter"]
    resources = local.oauth_credential_parameter_arns
  }

  # LAB-78. The sending-only Resend API key of the auth emails, read at cold start when
  # AUTH_ENABLED is true. Same key as above, so no kms:Decrypt either.
  statement {
    sid       = "ReadEmailApiKey"
    effect    = "Allow"
    actions   = ["ssm:GetParameter"]
    resources = [local.email_api_key_parameter_arn]
  }

  # LAB-57. Sends the auth emails through SES, from the stage sender address only, to the verified
  # recipients of the sandbox. The code sends through Resend since LAB-78; this statement stays only
  # for a revert during the transition, and the final pull request of LAB-78 removes it.
  statement {
    sid       = "SendAuthEmail"
    effect    = "Allow"
    actions   = ["ses:SendEmail"]
    resources = [local.email_identity_arn, local.email_recipient_identity_arns]

    condition {
      test     = "StringEquals"
      variable = "ses:FromAddress"
      values   = [local.email_sender]
    }
  }
}

resource "aws_iam_role_policy" "api_execution" {
  name   = local.api_name
  role   = aws_iam_role.api_execution.name
  policy = data.aws_iam_policy_document.api_execution.json
}

# Created here, before the function, so retention is set and Lambda never creates it on its own.
resource "aws_cloudwatch_log_group" "api" {
  name              = "/aws/lambda/${local.api_name}"
  retention_in_days = 7
}

resource "aws_lambda_function" "api" {
  function_name = local.api_name
  description   = "Certlab API (Hono) behind the stage HTTP API."
  role          = aws_iam_role.api_execution.arn

  runtime       = "nodejs26.x"
  architectures = ["arm64"]
  handler       = "index.handler"
  memory_size   = 256
  timeout       = 10

  filename         = var.lambda_package_path
  source_code_hash = local.lambda_package_hash

  # Changing any value updates the function configuration, so Lambda replaces every execution
  # environment and the new ones read the settings and the secrets again at cold start.
  environment {
    variables = local.api_environment
  }

  # Lambda writes its own lines as text. The application writes JSON lines to stdout (pino),
  # and Lambda forwards each one as is. No reserved concurrency.
  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.api.name
  }

  # The log group must exist before the function, and the role must be able to write to it.
  depends_on = [aws_cloudwatch_log_group.api, aws_iam_role_policy.api_execution]
}

resource "aws_apigatewayv2_api" "api" {
  name          = local.api_name
  description   = "Certlab API in stage."
  protocol_type = "HTTP"

  # The API answers only on its custom domain (domain.tf). The default execute-api endpoint rejects
  # every call.
  disable_execute_api_endpoint = true
}

resource "aws_apigatewayv2_integration" "api" {
  api_id                 = aws_apigatewayv2_api.api.id
  integration_type       = "AWS_PROXY"
  integration_method     = "POST"
  integration_uri        = aws_lambda_function.api.invoke_arn
  payload_format_version = "2.0"
}

# There is no catch-all, so a request outside these routes gets the API Gateway 404 and never
# reaches the function.
resource "aws_apigatewayv2_route" "health" {
  api_id    = aws_apigatewayv2_api.api.id
  route_key = "GET /health"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

# LAB-64. The auth routes. With AUTH_ENABLED=false they reach the function and get the application
# 404, so turning auth off never deletes a route (commands/stage-auth-rollout.md#exposure-point).
resource "aws_apigatewayv2_route" "auth" {
  api_id    = aws_apigatewayv2_api.api.id
  route_key = "ANY /auth/{proxy+}"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_route" "me_get" {
  api_id    = aws_apigatewayv2_api.api.id
  route_key = "GET /v1/me"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_route" "me_options" {
  api_id    = aws_apigatewayv2_api.api.id
  route_key = "OPTIONS /v1/me"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_stage" "default" {
  api_id      = aws_apigatewayv2_api.api.id
  name        = "$default"
  auto_deploy = true

  default_route_settings {
    throttling_rate_limit  = 5
    throttling_burst_limit = 10
  }
}

# API Gateway may invoke the function only for the routes above, one permission per route. IAM
# cannot enforce the source ARN for the CI role, so these values are what limit the invocation.
resource "aws_lambda_permission" "api_gateway_health" {
  statement_id  = "AllowHttpApiGetHealth"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.api.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.api.execution_arn}/*/GET/health"
}

# LAB-64. Any method of /auth/*: the method segment is a wildcard because the route is ANY.
resource "aws_lambda_permission" "api_gateway_auth" {
  statement_id  = "AllowHttpApiAuth"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.api.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.api.execution_arn}/*/*/auth/*"
}

resource "aws_lambda_permission" "api_gateway_me_get" {
  statement_id  = "AllowHttpApiGetMe"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.api.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.api.execution_arn}/*/GET/v1/me"
}

resource "aws_lambda_permission" "api_gateway_me_options" {
  statement_id  = "AllowHttpApiOptionsMe"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.api.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.api.execution_arn}/*/OPTIONS/v1/me"
}
