# Error alarms of the stage API (LAB-50): four CloudWatch alarms to inspect in the console during
# tests and investigations. They have no actions: no SNS topic, no subscription and no email. The
# signals, thresholds and the maintainer steps are in docs/stage-api-deploy.md#error-alarms, and the
# CI permissions in docs/github-oidc-runbook.md#phase-14-alarm-permissions.

locals {
  # One 5-minute period, one datapoint: stage traffic is low, so a single failure is worth a look.
  api_alarm_period_seconds = 300

  # 80% of the function timeout, so a slow invocation alarms before it times out.
  api_duration_threshold_ms = aws_lambda_function.api.timeout * 1000 * 0.8

  api_alarm_runbook = "Runbook: docs/stage-api-deploy.md#error-alarms in the certlab-monorepo repository."
}

# The four error alarms, keyed by the suffix of their name ("<api_name>-<key>"). They share one
# 5-minute period, one datapoint, ">= threshold" and missing data as not breaching. The CI role may
# write only alarms whose names start with "<api_name>-" (infra/modules/github-oidc).
locals {
  api_alarms = {
    # Invocation errors: timeouts, runtime crashes and unhandled rejections. An error that the Hono
    # handler turns into a 500 response is a successful invocation, so http-5xx covers it instead.
    lambda-errors = {
      description = "The stage API Lambda function had at least one invocation error in 5 minutes."
      namespace   = "AWS/Lambda"
      metric_name = "Errors"
      dimensions  = { FunctionName = aws_lambda_function.api.function_name }
      statistic   = "Sum"
      threshold   = 1
    }
    # The function has no reserved concurrency, so a throttle means the account limit. The API
    # Gateway throttling of the $default stage answers 429 and is not an error alarm.
    lambda-throttles = {
      description = "The stage API Lambda function was throttled at least once in 5 minutes."
      namespace   = "AWS/Lambda"
      metric_name = "Throttles"
      dimensions  = { FunctionName = aws_lambda_function.api.function_name }
      statistic   = "Sum"
      threshold   = 1
    }
    lambda-duration = {
      description = "The slowest stage API invocation in 5 minutes reached 80% of the function timeout."
      namespace   = "AWS/Lambda"
      metric_name = "Duration"
      dimensions  = { FunctionName = aws_lambda_function.api.function_name }
      statistic   = "Maximum"
      threshold   = local.api_duration_threshold_ms
    }
    # The application 500 and the API Gateway 5xx (integration failure or timeout). The ApiId
    # dimension is the private API id; the workflow redacts it from the plan log.
    http-5xx = {
      description = "The stage HTTP API answered at least one 5xx in 5 minutes."
      namespace   = "AWS/ApiGateway"
      metric_name = "5xx"
      dimensions = {
        ApiId = aws_apigatewayv2_api.api.id
        Stage = aws_apigatewayv2_stage.default.name
      }
      statistic = "Sum"
      threshold = 1
    }
  }
}

resource "aws_cloudwatch_metric_alarm" "api" {
  for_each = local.api_alarms

  alarm_name        = "${local.api_name}-${each.key}"
  alarm_description = "${each.value.description} ${local.api_alarm_runbook}"

  namespace   = each.value.namespace
  metric_name = each.value.metric_name
  dimensions  = each.value.dimensions

  statistic           = each.value.statistic
  period              = local.api_alarm_period_seconds
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = each.value.threshold
  treat_missing_data  = "notBreaching"
}
