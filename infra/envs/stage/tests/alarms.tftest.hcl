# Offline checks of the error alarms (LAB-50). The CI role may write only the topic
# "<api_name>-alarms" and the alarms whose names start with "<api_name>-" (infra/modules/github-oidc),
# so a renamed alarm or topic would fail the apply with AccessDenied after the merge. These runs
# catch it in the pull request. The aws provider is mocked, so no credentials or network are used.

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
    target          = module.github_oidc.aws_iam_role_policy.ci
    override_during = plan
    values = {
      id = "stage-certlab-ci-deploy:stage-certlab-ci-deploy"
    }
  }

  # A known topic ARN at plan time, so the runs below can check every alarm action.
  override_resource {
    target          = aws_sns_topic.api_alarms
    override_during = plan
    values = {
      arn = "arn:aws:sns:us-east-1:111111111111:stage-certlab-api-alarms"
    }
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
    condition     = aws_sns_topic.api_alarms.name == "stage-certlab-api-alarms"
    error_message = "The alarm topic must be named <api_name>-alarms, the only topic the CI role may write."
  }

  assert {
    condition = alltrue([
      for alarm in values(aws_cloudwatch_metric_alarm.api) : startswith(alarm.alarm_name, "stage-certlab-api-")
    ])
    error_message = "Every alarm name must start with <api_name>-, the prefix the CI role may write."
  }

  assert {
    condition     = local.api_alarm_topic_arn == "arn:aws:sns:us-east-1:111111111111:stage-certlab-api-alarms"
    error_message = "The topic ARN in the topic policy must be the ARN of the alarm topic."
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
      alarm.alarm_actions == toset([local.api_alarm_topic_arn]) &&
      alarm.ok_actions == toset([local.api_alarm_topic_arn]) &&
      length(coalesce(alarm.insufficient_data_actions, [])) == 0
    ])
    error_message = "Every alarm must notify only the alarm topic, on ALARM and OK, the only target the CI role may set."
  }

  assert {
    condition     = aws_sns_topic.api_alarms.arn == local.api_alarm_topic_arn
    error_message = "The topic ARN that the alarms and the CI policy use must be the ARN of the alarm topic."
  }
}
