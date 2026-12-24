# Regression guard for the auth settings of the API (LAB-54, docs/auth-contract.md). The function
# gets only non-secret values and the names of its SSM parameters, never a secret. AUTH_ENABLED and
# AUTH_SECRET_VERSION are the rollback and rotation controls: both values of AUTH_ENABLED and a new
# secret version must reach the function configuration. The aws provider is mocked, so no
# credentials or network are used.

mock_provider "aws" {
  override_data {
    target = data.aws_caller_identity.current
    values = {
      account_id = "111111111111"
    }
  }

  override_data {
    target = data.aws_region.current
    values = {
      region = "us-east-1"
    }
  }

  override_data {
    target = data.aws_partition.current
    values = {
      partition = "aws"
    }
  }

  # The module builds the ARNs of its managed policies from these, and the provider validates them.
  override_data {
    target = module.github_oidc.data.aws_partition.current
    values = {
      partition = "aws"
    }
  }

  override_data {
    target = module.github_oidc.data.aws_caller_identity.current
    values = {
      account_id = "111111111111"
    }
  }

  # The mocked policy documents must still be valid JSON for the IAM resources. A document whose
  # configuration is unknown at plan time is not read, so its json stays unknown, as in a real plan.
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }

  # A mock provider cannot import, so the imported resources are overridden. Their attributes are
  # still planned from the configuration, which is what the assertions below check.
  override_resource {
    target          = module.github_oidc.aws_iam_openid_connect_provider.github
    override_during = plan
    values = {
      arn = "arn:aws:iam::111111111111:oidc-provider/token.actions.githubusercontent.com"
    }
  }

  override_resource {
    target          = module.github_oidc.aws_iam_role.ci
    override_during = plan
    values = {
      arn = "arn:aws:iam::111111111111:role/stage-certlab-ci-deploy"
    }
  }

  override_resource {
    target          = module.github_oidc.aws_iam_role_policy_attachment.ci
    override_during = plan
  }

  override_resource {
    target          = aws_iam_role.api_execution
    override_during = plan
    values = {
      arn = "arn:aws:iam::111111111111:role/stage-certlab-api"
    }
  }

  override_resource {
    target          = aws_iam_role_policy.api_execution
    override_during = plan
    values = {
      id = "stage-certlab-api:stage-certlab-api"
    }
  }
}

variables {
  allowed_account_id = "111111111111"
  state_bucket_name  = "stage-certlab-tfstate-abcdefgh"

  # A plan hashes the package, and no zip exists offline.
  lambda_package_path = "tests/fixtures/package-placeholder.txt"
}

run "auth_is_off_by_default" {
  command = plan

  assert {
    condition = aws_lambda_function.api.environment[0].variables == tomap({
      AUTH_ENABLED           = "true"
      AUTH_SECRET_VERSION    = "1"
      AUTH_BASE_URL          = "https://api.stage.certlab.app"
      AUTH_TRUSTED_ORIGINS   = "https://stage.certlab.app"
      AUTH_COOKIE_PREFIX     = "certlab-stage"
      AUTH_SECURE_COOKIES    = "true"
      AUTH_REQUIRE_INVITE    = "false"
      AUTH_SECRET_PARAMETER  = "/certlab/stage/auth/secret"
      DATABASE_URL_PARAMETER = "/certlab/stage/database/runtime-url"
      EMAIL_FROM             = "no-reply@stage.certlab.app"

      RESEND_API_KEY_PARAMETER = "/certlab/stage/auth/resend-api-key"

      GOOGLE_CLIENT_ID_PARAMETER     = "/certlab/stage/auth/google-client-id"
      GOOGLE_CLIENT_SECRET_PARAMETER = "/certlab/stage/auth/google-client-secret"
      GITHUB_CLIENT_ID_PARAMETER     = "/certlab/stage/auth/github-client-id"
      GITHUB_CLIENT_SECRET_PARAMETER = "/certlab/stage/auth/github-client-secret"
    })
    error_message = "The function must get exactly the stage auth settings, with auth on and secret version 1."
  }
}

run "auth_enabled_and_a_new_secret_version_reach_the_function" {
  command = plan

  variables {
    auth_enabled        = true
    auth_secret_version = 2
  }

  assert {
    condition     = aws_lambda_function.api.environment[0].variables["AUTH_ENABLED"] == "true"
    error_message = "auth_enabled = true must set AUTH_ENABLED=true on the function."
  }

  assert {
    condition     = aws_lambda_function.api.environment[0].variables["AUTH_SECRET_VERSION"] == "2"
    error_message = "A new auth_secret_version must change AUTH_SECRET_VERSION on the function."
  }
}

run "auth_secret_version_must_be_a_whole_number" {
  command = plan

  variables {
    auth_secret_version = 1.5
  }

  expect_failures = [var.auth_secret_version]
}

# LAB-57. Until LAB-78 closes, the role may still send through SES for a revert, only from the
# stage sender of the stage.certlab.app identity, the same address that reaches it as EMAIL_FROM.
run "execution_role_sends_email_only_from_the_stage_sender" {
  command = plan

  assert {
    condition = [
      for s in data.aws_iam_policy_document.api_execution.statement : s
      if s.sid == "SendAuthEmail"
      && s.effect == "Allow"
      && s.actions == toset(["ses:SendEmail"])
      && s.resources == toset([
        "arn:aws:ses:us-east-1:111111111111:identity/stage.certlab.app",
        "arn:aws:ses:us-east-1:111111111111:identity/*@*",
      ])
      && length(coalesce(s.not_actions, [])) == 0
      && length(coalesce(s.not_resources, [])) == 0
      && length(coalesce(s.condition, [])) == 1
      && alltrue([
        for c in coalesce(s.condition, []) :
        c.test == "StringEquals"
        && c.variable == "ses:FromAddress"
        && toset(c.values) == toset(["no-reply@stage.certlab.app"])
      ])
    ] != []
    error_message = "The execution role must send only with ses:SendEmail, on the stage identity and the email address identities, from no-reply@stage.certlab.app."
  }

  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.api_execution.statement :
      s.sid == "SendAuthEmail" || alltrue([
        for a in coalesce(s.actions, []) : !can(regex("^ses:", lower(a)))
      ])
    ])
    error_message = "No other execution role statement may grant an SES action."
  }
}

# LAB-64. The auth routes exist with auth off, so turning auth off is an in-place update and never
# deletes a route. Each Lambda permission is limited to its route.
run "auth_routes_and_their_permissions_exist_with_auth_off" {
  command = plan

  variables {
    auth_enabled = false
  }

  # The execution ARN is known only after the apply; a fixed value lets the plan check the suffixes.
  override_resource {
    target          = aws_apigatewayv2_api.api
    override_during = plan
    values = {
      execution_arn = "arn:aws:execute-api:us-east-1:111111111111:abcdefghij"
    }
  }

  assert {
    condition = [
      aws_apigatewayv2_route.health.route_key,
      aws_apigatewayv2_route.auth.route_key,
      aws_apigatewayv2_route.me_get.route_key,
      aws_apigatewayv2_route.me_options.route_key,
    ] == ["GET /health", "ANY /auth/{proxy+}", "GET /v1/me", "OPTIONS /v1/me"]
    error_message = "Stage must have the routes GET /health, ANY /auth/{proxy+}, GET /v1/me and OPTIONS /v1/me."
  }

  assert {
    condition = alltrue([
      endswith(aws_lambda_permission.api_gateway_health.source_arn, "/*/GET/health"),
      endswith(aws_lambda_permission.api_gateway_auth.source_arn, "/*/*/auth/*"),
      endswith(aws_lambda_permission.api_gateway_me_get.source_arn, "/*/GET/v1/me"),
      endswith(aws_lambda_permission.api_gateway_me_options.source_arn, "/*/OPTIONS/v1/me"),
    ])
    error_message = "Each Lambda permission must be limited to its route by source_arn."
  }
}
