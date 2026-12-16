# Error alarms of the stage API (LAB-50): four CloudWatch alarms that notify one SNS topic. The
# signals, thresholds and the maintainer steps are in docs/stage-api-deploy.md#error-alarms, and
# the CI permissions in docs/github-oidc-runbook.md#phase-14-alarm-permissions.
#
# The private destination is not declared here. The maintainer subscribes it to the topic in the
# console and confirms it, so the address stays out of the repository, the state and the plan.

locals {
  # The CI role may write only this topic and the alarms whose names start with "<api_name>-"
  # (infra/modules/github-oidc). Both ARNs are built from names, like api_log_group_arn.
  api_alarm_topic_name = "${local.api_name}-alarms"
  api_alarm_topic_arn  = "arn:${data.aws_partition.current.partition}:sns:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:${local.api_alarm_topic_name}"
  api_alarm_arn_prefix = "arn:${data.aws_partition.current.partition}:cloudwatch:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:alarm:${local.api_name}-"

  # One 5-minute period, one datapoint: stage traffic is low, so a single failure is worth a look.
  api_alarm_period_seconds = 300

  # 80% of the function timeout, so a slow invocation alarms before it times out.
  api_duration_threshold_ms = aws_lambda_function.api.timeout * 1000 * 0.8

  api_alarm_runbook = "Runbook: docs/stage-api-deploy.md#error-alarms in the certlab-monorepo repository."
}

# Only CloudWatch alarms of this API, in this account, may publish. No other principal is named:
# the maintainer manages the subscription with an IAM permission of the account.
data "aws_iam_policy_document" "api_alarm_topic" {
  statement {
    sid       = "AllowApiAlarmsToPublish"
    effect    = "Allow"
    actions   = ["sns:Publish"]
    resources = [local.api_alarm_topic_arn]

    principals {
      type        = "Service"
      identifiers = ["cloudwatch.amazonaws.com"]
    }

    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["${local.api_alarm_arn_prefix}*"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
  }
}

# No server-side encryption: CloudWatch cannot publish to a topic encrypted with the AWS managed
# key, and a customer managed key is a cost and a key policy that this alarm scope does not need.
# The messages hold alarm metadata only. See docs/stage-api-deploy.md#error-alarms.
resource "aws_sns_topic" "api_alarms" {
  name   = local.api_alarm_topic_name
  policy = data.aws_iam_policy_document.api_alarm_topic.json
}

# Invocation errors: timeouts, runtime crashes and unhandled rejections. An error that the Hono
# handler turns into a 500 response is a successful invocation, so the 5xx alarm covers it instead.
resource "aws_cloudwatch_metric_alarm" "api_lambda_errors" {
  alarm_name        = "${local.api_name}-lambda-errors"
  alarm_description = "The stage API Lambda function had at least one invocation error in 5 minutes. ${local.api_alarm_runbook}"

  namespace   = "AWS/Lambda"
  metric_name = "Errors"
  dimensions = {
    FunctionName = aws_lambda_function.api.function_name
  }

  statistic           = "Sum"
  period              = local.api_alarm_period_seconds
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  treat_missing_data  = "notBreaching"

  alarm_actions = [aws_sns_topic.api_alarms.arn]
  ok_actions    = [aws_sns_topic.api_alarms.arn]
}

# Lambda throttles. The function has no reserved concurrency, so this means the account limit.
# The API Gateway throttling of the $default stage answers 429 and is not an error alarm.
resource "aws_cloudwatch_metric_alarm" "api_lambda_throttles" {
  alarm_name        = "${local.api_name}-lambda-throttles"
  alarm_description = "The stage API Lambda function was throttled at least once in 5 minutes. ${local.api_alarm_runbook}"

  namespace   = "AWS/Lambda"
  metric_name = "Throttles"
  dimensions = {
    FunctionName = aws_lambda_function.api.function_name
  }

  statistic           = "Sum"
  period              = local.api_alarm_period_seconds
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  treat_missing_data  = "notBreaching"

  alarm_actions = [aws_sns_topic.api_alarms.arn]
  ok_actions    = [aws_sns_topic.api_alarms.arn]
}

# The slowest invocation of the period reached 80% of the timeout.
resource "aws_cloudwatch_metric_alarm" "api_lambda_duration" {
  alarm_name        = "${local.api_name}-lambda-duration"
  alarm_description = "The slowest stage API invocation in 5 minutes reached 80% of the function timeout. ${local.api_alarm_runbook}"

  namespace   = "AWS/Lambda"
  metric_name = "Duration"
  dimensions = {
    FunctionName = aws_lambda_function.api.function_name
  }

  statistic           = "Maximum"
  period              = local.api_alarm_period_seconds
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = local.api_duration_threshold_ms
  treat_missing_data  = "notBreaching"

  alarm_actions = [aws_sns_topic.api_alarms.arn]
  ok_actions    = [aws_sns_topic.api_alarms.arn]
}

# 5xx responses of the HTTP API: the application 500 and the API Gateway 5xx (integration failure
# or timeout). The ApiId dimension is the private API id; the workflow redacts it from the plan log.
resource "aws_cloudwatch_metric_alarm" "api_http_5xx" {
  alarm_name        = "${local.api_name}-http-5xx"
  alarm_description = "The stage HTTP API answered at least one 5xx in 5 minutes. ${local.api_alarm_runbook}"

  namespace   = "AWS/ApiGateway"
  metric_name = "5xx"
  dimensions = {
    ApiId = aws_apigatewayv2_api.api.id
    Stage = aws_apigatewayv2_stage.default.name
  }

  statistic           = "Sum"
  period              = local.api_alarm_period_seconds
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  treat_missing_data  = "notBreaching"

  alarm_actions = [aws_sns_topic.api_alarms.arn]
  ok_actions    = [aws_sns_topic.api_alarms.arn]
}
