# Offline checks of the error alarms (LAB-50). The CI role may write only the alarms whose names
# start with "<api_name>-", and only without actions (infra/modules/github-oidc), so a renamed alarm
# or an alarm action would fail the apply with AccessDenied after the merge. These runs catch it in
# the pull request. The aws provider is mocked, so no credentials or network are used.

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

  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }

  # A mock provider cannot import, so the imported resources are overridden, as in
  # imports-known.tftest.hcl.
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

run "alarms_stay_inside_the_ci_scope" {
  command = plan

  assert {
    condition = alltrue([
      for alarm in values(aws_cloudwatch_metric_alarm.api) : startswith(alarm.alarm_name, "stage-certlab-api-")
    ])
    error_message = "Every alarm name must start with <api_name>-, the prefix the CI role may write."
  }

  assert {
    condition     = aws_cloudwatch_metric_alarm.api["lambda-duration"].threshold == 8000
    error_message = "The duration alarm must fire at 80% of the 10 s function timeout."
  }

  assert {
    condition = alltrue([
      for alarm in values(aws_cloudwatch_metric_alarm.api) : alarm.treat_missing_data == "notBreaching" && alarm.period == 300 && alarm.evaluation_periods == 1
    ])
    error_message = "Every alarm uses one 5-minute period and treats missing data as not breaching."
  }

  assert {
    condition = alltrue([
      for alarm in values(aws_cloudwatch_metric_alarm.api) :
      length(coalesce(alarm.alarm_actions, [])) == 0 &&
      length(coalesce(alarm.ok_actions, [])) == 0 &&
      length(coalesce(alarm.insufficient_data_actions, [])) == 0
    ])
    error_message = "No alarm may have an action: the CI role may write alarms only without actions."
  }
}
