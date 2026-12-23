# Regression guard for the SSM parameters (LAB-52, LAB-54, LAB-59, LAB-60). The execution role of the API reads only
# the runtime URL, the auth secret and the OAuth credentials, and the CI role reads only the migration URL, each with
# ssm:GetParameter and nothing else from SSM or KMS (the AWS managed key aws/ssm needs no kms:Decrypt in the policy).
# The policy documents are mocked, so the checks read the statements of their configuration. The
# aws provider is mocked, so no credentials or network are used.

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

run "execution_role_reads_only_the_runtime_url_the_auth_secrets_and_the_email_api_key" {
  command = plan

  assert {
    condition = [
      for s in data.aws_iam_policy_document.api_execution.statement : s
      if s.sid == "ReadRuntimeDatabaseUrl"
      && s.effect == "Allow"
      && s.actions == toset(["ssm:GetParameter"])
      && s.resources == toset(["arn:aws:ssm:us-east-1:111111111111:parameter/certlab/stage/database/runtime-url"])
      && length(coalesce(s.not_actions, [])) == 0
      && length(coalesce(s.not_resources, [])) == 0
      && length(coalesce(s.condition, [])) == 0
    ] != []
    error_message = "The execution role must read the runtime URL with ssm:GetParameter only."
  }

  assert {
    condition = [
      for s in data.aws_iam_policy_document.api_execution.statement : s
      if s.sid == "ReadAuthSecret"
      && s.effect == "Allow"
      && s.actions == toset(["ssm:GetParameter"])
      && s.resources == toset(["arn:aws:ssm:us-east-1:111111111111:parameter/certlab/stage/auth/secret"])
      && length(coalesce(s.not_actions, [])) == 0
      && length(coalesce(s.not_resources, [])) == 0
      && length(coalesce(s.condition, [])) == 0
    ] != []
    error_message = "The execution role must read the auth secret with ssm:GetParameter only."
  }

  assert {
    condition = [
      for s in data.aws_iam_policy_document.api_execution.statement : s
      if s.sid == "ReadOAuthCredentials"
      && s.effect == "Allow"
      && s.actions == toset(["ssm:GetParameter"])
      && s.resources == toset([
        "arn:aws:ssm:us-east-1:111111111111:parameter/certlab/stage/auth/google-client-id",
        "arn:aws:ssm:us-east-1:111111111111:parameter/certlab/stage/auth/google-client-secret",
        "arn:aws:ssm:us-east-1:111111111111:parameter/certlab/stage/auth/github-client-id",
        "arn:aws:ssm:us-east-1:111111111111:parameter/certlab/stage/auth/github-client-secret",
      ])
      && length(coalesce(s.not_actions, [])) == 0
      && length(coalesce(s.not_resources, [])) == 0
      && length(coalesce(s.condition, [])) == 0
    ] != []
    error_message = "The execution role must read the OAuth credentials with ssm:GetParameter only."
  }

  assert {
    condition = [
      for s in data.aws_iam_policy_document.api_execution.statement : s
      if s.sid == "ReadEmailApiKey"
      && s.effect == "Allow"
      && s.actions == toset(["ssm:GetParameter"])
      && s.resources == toset(["arn:aws:ssm:us-east-1:111111111111:parameter/certlab/stage/auth/resend-api-key"])
      && length(coalesce(s.not_actions, [])) == 0
      && length(coalesce(s.not_resources, [])) == 0
      && length(coalesce(s.condition, [])) == 0
    ] != []
    error_message = "The execution role must read the Resend API key with ssm:GetParameter only."
  }

  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.api_execution.statement :
      contains(["ReadRuntimeDatabaseUrl", "ReadAuthSecret", "ReadOAuthCredentials", "ReadEmailApiKey"], s.sid) || alltrue([
        for a in coalesce(s.actions, []) : !can(regex("^(ssm|kms|\\*)", lower(a)))
      ])
    ])
    error_message = "No other execution role statement may grant an SSM or KMS action."
  }

  assert {
    condition = alltrue([
      for s in data.aws_iam_policy_document.api_execution.statement :
      length(coalesce(s.not_actions, [])) == 0 && length(coalesce(s.not_resources, [])) == 0
    ])
    error_message = "No execution role statement may use NotAction or NotResource."
  }
}

run "ci_role_reads_only_the_migration_url" {
  command = plan

  module {
    source = "../../modules/github-oidc"
  }

  variables {
    role_name         = "stage-certlab-ci-deploy"
    github_subject    = "repo:example@1/example@2:environment:stage"
    state_bucket_name = "stage-certlab-tfstate-abcdefgh"
    state_key         = "envs/stage/terraform.tfstate"
    api_name          = "stage-certlab-api"
    api_domain_name   = "api.stage.certlab.app"
  }

  assert {
    condition = [
      for s in data.aws_iam_policy_document.migration.statement : s
      if s.sid == "ReadMigrationDatabaseUrl"
      && s.effect == "Allow"
      && s.actions == toset(["ssm:GetParameter"])
      && s.resources == toset(["arn:aws:ssm:us-east-1:111111111111:parameter/certlab/stage/database/migration-url"])
      && length(coalesce(s.not_actions, [])) == 0
      && length(coalesce(s.not_resources, [])) == 0
      && length(coalesce(s.condition, [])) == 0
    ] != []
    error_message = "The CI role must read the migration URL with ssm:GetParameter only."
  }

  assert {
    condition = alltrue([
      for s in flatten([
        for d in [
          data.aws_iam_policy_document.state,
          data.aws_iam_policy_document.migration,
          data.aws_iam_policy_document.iam,
          data.aws_iam_policy_document.lambda,
          data.aws_iam_policy_document.http_api,
          data.aws_iam_policy_document.api_domain,
          data.aws_iam_policy_document.alarms,
        ] : d.statement
      ]) :
      s.sid == "ReadMigrationDatabaseUrl" || alltrue([
        for a in coalesce(s.actions, []) : !can(regex("^(ssm|kms|\\*)", lower(a)))
      ])
    ])
    error_message = "No other CI role statement may grant an SSM or KMS action."
  }
}
