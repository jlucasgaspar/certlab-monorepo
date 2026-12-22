# Regression guard: every imported resource must plan with values that are known at plan time.
# The CI role cannot update the execution role policy or the federation (it has no IAM write action),
# so an imported resource that plans an in-place update fails the apply halfway. This happens when
# an imported attribute depends on a resource that does not exist yet, such as a log group ARN.
# The aws provider is mocked, so no credentials or network are used.
#
# If an imported value is unknown, this run fails with "Provider produced invalid object ... The
# returned state contains unknown values" (or an assertion error). Build such values from names,
# not from attributes of resources that do not exist yet.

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

run "imported_policies_are_known_at_plan" {
  command = plan

  assert {
    condition     = aws_iam_role_policy.api_execution.policy != null
    error_message = "The execution role policy must be known at plan time, or the first plan shows an update that CI cannot apply."
  }

  assert {
    condition     = aws_iam_role.api_execution.assume_role_policy != null
    error_message = "The execution role trust policy must be known at plan time."
  }
}
