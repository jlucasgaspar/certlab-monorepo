# Check stage (read-only)

Confirm that a deploy worked, or collect evidence for an issue, without changing anything.

**Who runs it:** any agent or the maintainer, with the `certlab-stage-read` profile ([maintainer-local-setup.md](../docs/maintainer-local-setup.md#aws-cli-profile)). **Result:** sanitized values you can record with the date.

## Before you start

- Run in bash, from the repository root, in a private shell, without `set -x`.
- Paste only sanitized output: never the account ID, the API ID or the `execute-api` URL.
- Use `curl -s` and drop curl's errors: `curl -S` prints the URL in its error messages.

## Confirm the result

A deploy worked when all of these hold:

1. The run of the merge (or the dispatch) is green, and its job summary shows the `Revision`, the event, that it applied, and `Smoke test: pass`.
2. If it migrated, the summary shows the `Schema revision` line and `verify-grants.sql: <n> checks, 0 failed`.
3. Optional: find the smoke request in the logs ([Correlate a call](#correlate-a-call-in-cloudwatch-logs)).

## Correlate a call in CloudWatch Logs

The smoke test prints the `X-Request-ID`; the app logs it as `requestId`:

```sh
export AWS_PROFILE=certlab-stage-read AWS_REGION=us-east-1
REQUEST_ID='<request id printed by the smoke test>'
aws --profile certlab-stage-read logs filter-log-events --log-group-name /aws/lambda/stage-certlab-api \
  --start-time "$(( ($(date +%s) - 3600) * 1000 ))" \
  --filter-pattern "\"${REQUEST_ID}\"" \
  --query 'events[].message' --output text |
  jq -c '{requestId, method, route, status}'
```

Expect one line with the same `requestId`, `GET`, `/health` and `200`. Record only that line and the date.

## Check the custom domain

Reads the [custom domain target](../docs/stage-api-deploy.md#custom-domain-target), its status and the certificate ID:

```sh
(
  set -euo pipefail
  unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_PROFILE
  tmp="$(mktemp -d)"
  trap 'rm -r "$tmp"' EXIT
  aws_read() {
    aws --profile certlab-stage-read --region us-east-1 --output json "$@" 2>"$tmp/error" ||
      { scripts/compare-iam-policy.sh --mask <"$tmp/error" >&2; return 1; }
  }
  aws_read apigatewayv2 get-domain-name --domain-name api.stage.certlab.app | jq '.DomainNameConfigurations[0]
    | {target: .ApiGatewayDomainName, status: .DomainNameStatus, certificateId: (.CertificateArn // "" | split("/") | last)}'
  aws_read apigatewayv2 get-api-mappings --domain-name api.stage.certlab.app | jq '[.Items[] | {key: .ApiMappingKey, stage: .Stage}]'
)
dig CNAME api.stage.certlab.app +short
curl -s -i https://api.stage.certlab.app/health 2>/dev/null
```

Expect `AVAILABLE`, one mapping with an empty key and `$default`, `dig` returning the target, and `HTTP/2 200` with `X-Request-ID` and `{"status":"ok"}`. Keep the target and the certificate ID in your terminal; issues and pull requests do not need them.

## Read the API id

The next two checks use these variables:

```sh
export AWS_PROFILE=certlab-stage-read AWS_REGION=us-east-1
API_ID="$(aws --profile certlab-stage-read apigatewayv2 get-apis --query "Items[?Name=='stage-certlab-api'].ApiId | [0]" --output text)"
EXEC_URL="$(aws --profile certlab-stage-read apigatewayv2 get-api --api-id "$API_ID" --query ApiEndpoint --output text)"
```

## Check the default endpoint is disabled

Passes only when `DisableExecuteApiEndpoint` is `True` and the default endpoint answers `404` (a disabled HTTP API endpoint answers 404, per [AWS re:Post](https://repost.aws/knowledge-center/api-gateway-disable-endpoint)). It prints neither the URL nor the id:

```sh
(
  disabled="$(aws --profile certlab-stage-read apigatewayv2 get-api --api-id "$API_ID" --query DisableExecuteApiEndpoint --output text)"
  [ "$disabled" = True ] || { echo "DisableExecuteApiEndpoint is ${disabled:-empty}, expected True"; exit 1; }
  case "$EXEC_URL" in
    https://*.execute-api.us-east-1.amazonaws.com) ;;
    *) echo 'EXEC_URL is not an execute-api HTTPS URL'; exit 1 ;;
  esac
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$EXEC_URL/health" 2>/dev/null)" ||
    { echo "default endpoint /health: transport error (${code:-no code})"; exit 1; }
  [ "$code" = 404 ] || { echo "default endpoint /health: $code, expected 404"; exit 1; }
  echo 'default endpoint /health: 404, disabled'
)
```

## Check routes, function and role

Expect only `GET /health`, `ANY /auth/{proxy+}`, `GET /v1/me` and `OPTIONS /v1/me`, one `AWS_PROXY` integration with payload `2.0`, `AutoDeploy` true, rate 5, burst 10; `nodejs26.x`, `arm64`, 256, 10, `Text`, no reserved concurrency (`{}`); an invoke policy with four statements for `apigateway.amazonaws.com` whose `SourceArn` ends in `/*/GET/health`, `/*/*/auth/*`, `/*/GET/v1/me` and `/*/OPTIONS/v1/me`; the trust to `lambda.amazonaws.com`, the four tags and retention 7. The `sed` filters replace the account ID and the API ID:

```sh
aws --profile certlab-stage-read apigatewayv2 get-routes --api-id "$API_ID" --query 'Items[].RouteKey'
aws --profile certlab-stage-read apigatewayv2 get-integrations --api-id "$API_ID" --query 'Items[].{type:IntegrationType,payload:PayloadFormatVersion}'
aws --profile certlab-stage-read apigatewayv2 get-stage --api-id "$API_ID" --stage-name '$default' \
  --query '{autoDeploy:AutoDeploy,rate:DefaultRouteSettings.ThrottlingRateLimit,burst:DefaultRouteSettings.ThrottlingBurstLimit}'
aws --profile certlab-stage-read lambda get-function-configuration --function-name stage-certlab-api \
  --query '{runtime:Runtime,arch:Architectures,memory:MemorySize,timeout:Timeout,logFormat:LoggingConfig.LogFormat,logGroup:LoggingConfig.LogGroup}'
aws --profile certlab-stage-read lambda get-function-concurrency --function-name stage-certlab-api
aws --profile certlab-stage-read lambda get-policy --function-name stage-certlab-api --query Policy --output text \
  | sed -E 's/[0-9]{12}/<account-id>/g; s/execute-api:([a-z0-9-]+):<account-id>:[a-z0-9]+/execute-api:\1:<account-id>:<api-id>/g'
aws --profile certlab-stage-read iam get-role --role-name stage-certlab-api \
  --query 'Role.{path:Path,description:Description,session:MaxSessionDuration,trust:AssumeRolePolicyDocument,tags:Tags}'
aws --profile certlab-stage-read iam get-role-policy --role-name stage-certlab-api --policy-name stage-certlab-api --query PolicyDocument \
  | sed -E 's/[0-9]{12}/<account-id>/g'
aws --profile certlab-stage-read logs describe-log-groups --log-group-name-prefix /aws/lambda/stage-certlab-api \
  --query 'logGroups[].{name:logGroupName,retentionDays:retentionInDays}'
```

## Check the alarms

Record only these values and the date:

```sh
export AWS_PROFILE=certlab-stage-read AWS_REGION=us-east-1
aws --profile certlab-stage-read cloudwatch describe-alarms --alarm-name-prefix stage-certlab-api- \
  --query 'MetricAlarms[].{name: AlarmName, state: StateValue, namespace: Namespace, metric: MetricName,
    statistic: Statistic, threshold: Threshold, period: Period, missing: TreatMissingData,
    actions: length(AlarmActions), ok: length(OKActions), insufficient: length(InsufficientDataActions)}' \
  --output json
```

Expect the four alarms of [Error alarms](../docs/stage-api-deploy.md#error-alarms) with `actions`, `ok` and `insufficient` equal to 0.
