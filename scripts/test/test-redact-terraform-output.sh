#!/usr/bin/env bash
# Offline test of the redaction scripts with realistic Terraform output and a fake `aws` command.
# The id below is fake. No credentials or network are used.

set -euo pipefail

cd "$(dirname "$0")/../.."

workdir="$(mktemp -d)"
trap 'rm -rf "$workdir"' EXIT

id="abc123def4"

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

# None of the fixture ids may appear in the output, in any case.
assert_no_id() {
  local fixture
  for fixture in "$id" zzz999yyy8; do
    if grep -Fiq -- "$fixture" <<<"$1"; then fail "$2: an id is still in the output"; fi
  done
}

# 1. A first apply that succeeds.
first_apply="$(cat <<SAMPLE
aws_cloudwatch_log_group.api: Creating...
aws_cloudwatch_log_group.api: Creation complete after 0s [id=/aws/lambda/stage-certlab-api]
aws_lambda_function.api: Creating...
aws_lambda_function.api: Creation complete after 14s [id=stage-certlab-api]
aws_apigatewayv2_api.api: Creating...
aws_apigatewayv2_api.api: Creation complete after 1s [id=$id]
aws_apigatewayv2_integration.api: Creating...
aws_apigatewayv2_stage.default: Creating...
aws_lambda_permission.api_gateway_health: Creating...
aws_apigatewayv2_integration.api: Creation complete after 1s [id=k1m2n3o]
aws_apigatewayv2_route.health: Creating...
aws_apigatewayv2_stage.default: Creation complete after 2s [id=\$default]
aws_apigatewayv2_route.health: Creation complete after 1s [id=p4q5r6s]
aws_lambda_permission.api_gateway_health: Creation complete after 1s [id=AllowHttpApiGetHealth]

Apply complete! Resources: 7 added, 0 changed, 0 destroyed.

Outputs:

api_url = <sensitive>
SAMPLE
)"
out="$(printf '%s\n' "$first_apply" | scripts/redact-terraform-output.sh)"
assert_no_id "$out" 'first apply'
grep -Fq 'aws_apigatewayv2_api.api: Creation complete after 1s [id=***]' <<<"$out" || fail 'first apply: id line not redacted as expected'
grep -Fq 'aws_apigatewayv2_integration.api: Creation complete after 1s [id=k1m2n3o]' <<<"$out" || fail 'first apply: other ids must stay'
grep -Fq 'Apply complete! Resources: 7 added, 0 changed, 0 destroyed.' <<<"$out" || fail 'first apply: summary changed'
[[ "$(wc -l <<<"$out")" -eq "$(wc -l <<<"$first_apply")" ]] || fail 'first apply: the line count changed'

# 2. An apply that fails after the API was created, with the id in an error message.
failed_apply="$(cat <<SAMPLE
aws_apigatewayv2_api.api: Creation complete after 1s [id=$id]
aws_apigatewayv2_stage.default: Creating...
aws_lambda_permission.api_gateway_health: Creating...
╷
│ Error: creating API Gateway v2 Stage: operation error ApiGatewayV2: CreateStage, https response error StatusCode: 403, RequestID: 11111111-2222-3333-4444-555555555555, api error AccessDeniedException: User is not authorized to perform: apigateway:POST on resource: arn:aws:apigateway:us-east-1::/apis/$id/stages
│ 
│   with aws_apigatewayv2_stage.default,
│   on api.tf line 137, in resource "aws_apigatewayv2_stage" "default":
│  137: resource "aws_apigatewayv2_stage" "default" {
│ 
╵
╷
│ Error: adding Lambda Permission (stage-certlab-api/AllowHttpApiGetHealth): AccessDeniedException for arn:aws:execute-api:us-east-1:111111111111:$id/*/GET/health
╵
SAMPLE
)"
out="$(printf '%s\n' "$failed_apply" | scripts/redact-terraform-output.sh)"
assert_no_id "$out" 'failed apply'
grep -Fq '/apis/***/stages' <<<"$out" || fail 'failed apply: the API path was not redacted'
grep -Fq 'arn:aws:execute-api:us-east-1:111111111111:***/*/GET/health' <<<"$out" || fail 'failed apply: the execute-api ARN was not redacted as expected'
grep -Fq 'AccessDeniedException' <<<"$out" || fail 'failed apply: the error text changed'

# 3. A later refresh-only or no-change plan, and a plan that updates resources and shows api_id,
#    the invoke URL, a host name and the permission source ARN.
later_plan="$(cat <<SAMPLE
aws_apigatewayv2_api.api: Refreshing state... [id=$id]
aws_apigatewayv2_route.health: Refreshing state... [id=p4q5r6s]
aws_lambda_permission.api_gateway_health: Refreshing state... [id=AllowHttpApiGetHealth]

Terraform will perform the following actions:

  # aws_apigatewayv2_stage.default will be updated in-place
  ~ resource "aws_apigatewayv2_stage" "default" {
      ~ auto_deploy = true -> false
        api_id      = "$id"
        invoke_url  = "https://$id.execute-api.us-east-1.amazonaws.com/"
        id          = "\$default"
    }

  # aws_lambda_permission.api_gateway_health must be replaced
  ~ source_arn = "arn:aws:execute-api:us-east-1:111111111111:$id/*/GET/health" -> (known after apply)
SAMPLE
)"
out="$(printf '%s\n' "$later_plan" | scripts/redact-terraform-output.sh)"
assert_no_id "$out" 'later plan'
grep -Fq 'auto_deploy = true -> false' <<<"$out" || fail 'later plan: the diff changed'
grep -Fq 'api_id = "***"' <<<"$out" || fail 'later plan: api_id was not redacted'
grep -Fq 'https://***.execute-api.us-east-1.amazonaws.com/' <<<"$out" || fail 'later plan: the host was not redacted'

# 3b. A provider error quotes the id before any [id=...] line, and a replacement diff shows two api_id
#     values (the old and the new one).
early_error="$(cat <<SAMPLE
│ Error: reading API Gateway v2 API ($id): operation error ApiGatewayV2: GetApi, https response error StatusCode: 403, RequestID: 11111111-2222-3333-4444-555555555555, api error AccessDeniedException
│ Error: reading API Gateway v2 Stage ($id/\$default): operation error ApiGatewayV2: GetStage, https response error StatusCode: 403
│ Error: reading API Gateway v2 Route (p4q5r6s): later line that repeats $id in a log
SAMPLE
)"
out="$(printf '%s\n' "$early_error" | scripts/redact-terraform-output.sh)"
assert_no_id "$out" 'early error'
grep -Fq 'reading API Gateway v2 API (***): operation error' <<<"$out" || fail 'early error: the API line was not redacted as expected'
grep -Fq 'AccessDeniedException' <<<"$out" || fail 'early error: the error text changed'

replace_diff="$(cat <<SAMPLE
  ~ api_id      = "$id" -> "zzz999yyy8" # forces replacement
  ~ api_id = "zzz999yyy8" -> "$id"
SAMPLE
)"
out="$(printf '%s\n' "$replace_diff" | scripts/redact-terraform-output.sh)"
assert_no_id "$out" 'replacement diff'
grep -Fq 'zzz999yyy8' <<<"$out" && fail 'replacement diff: the new value was not redacted'
[[ "$(grep -c 'api_id = "\*\*\*" -> "\*\*\*"' <<<"$out")" -eq 2 ]] || fail 'replacement diff: both values must be redacted'
grep -Fq '# forces replacement' <<<"$out" || fail 'replacement diff: the trailing comment changed'

# 3b'. The 5xx alarm dimension, after the API was replaced: the old id is known to no lookup.
dimension_diff="$(cat <<SAMPLE
      ~ dimensions = {
          ~ "ApiId" = "zzz999yyy8" -> "$id"
            "Stage" = "\$default"
        }
      + "ApiId" = "zzz999yyy8"
SAMPLE
)"
out="$(printf '%s\n' "$dimension_diff" | STAGE_API_IDS="" scripts/redact-terraform-output.sh)"
assert_no_id "$out" 'alarm dimension'
grep -Fq '~ "ApiId" = "***" -> "***"' <<<"$out" || fail 'alarm dimension: the replacement was not redacted as expected'
grep -Fq '+ "ApiId" = "***"' <<<"$out" || fail 'alarm dimension: a single value was not redacted'
grep -Fq '"Stage" = "$default"' <<<"$out" || fail 'alarm dimension: another dimension changed'

# 3c. Case, the "elapsed" form, fips hosts, URL-encoded paths and provider errors in parentheses.
upper_id="ABC123DEF4"
forms="$(cat <<SAMPLE
aws_apigatewayv2_api.api: Still modifying... [id=$id, 10s elapsed]
https://$upper_id.EXECUTE-API.US-EAST-1.AMAZONAWS.COM/health
https://$id.execute-api-fips.us-east-1.amazonaws.com/health
GET https://apigateway.us-east-1.amazonaws.com/v2/tags/arn%3Aaws%3Aapigateway%3Aus-east-1%3A%3A%2Fapis%2F$id
Error: waiting for API Gateway v2 API ($id) update: timeout
Error: reading API Gateway V2 Integration ($upper_id/k1m2n3o): not found
the same id in capitals, $upper_id, and in lower case, $id
SAMPLE
)"
out="$(printf '%s\n' "$forms" | scripts/redact-terraform-output.sh)"
assert_no_id "$out" 'case and forms'
if grep -Fiq -- "$id" <<<"$out"; then fail 'case and forms: the id is still there in another case'; fi
grep -Fq '[id=***, 10s elapsed]' <<<"$out" || fail 'elapsed form: not redacted as expected'
grep -Fq 'https://***.EXECUTE-API.US-EAST-1.AMAZONAWS.COM/health' <<<"$out" || fail 'uppercase host: not redacted as expected'
grep -Fq 'https://***.execute-api-fips.us-east-1.amazonaws.com/health' <<<"$out" || fail 'fips host: not redacted as expected'
grep -Fq '%2Fapis%2F***' <<<"$out" || fail 'encoded path: not redacted as expected'
grep -Fq 'waiting for API Gateway v2 API (***) update: timeout' <<<"$out" || fail 'provider error: not redacted as expected'
grep -Fq 'API Gateway V2 Integration (***/k1m2n3o)' <<<"$out" || fail 'integration error: not redacted as expected'

# The error form alone teaches the id: it has no [id=...] line before it, and the id then shows up on
# its own on a later line.
only_error="$(printf 'Error: reading API Gateway v2 API (%s): operation error\nlater line with %s alone\n' "$id" "$id")"
out="$(printf '%s\n' "$only_error" | scripts/redact-terraform-output.sh)"
assert_no_id "$out" 'learned from an error'

# An IAM action and ARNs without an id are not changed.
iam='Action: execute-api:Invoke on arn:aws:execute-api:us-east-1:*:* and arn:aws:apigateway:us-east-1::/apis/*'
out="$(printf '%s\n' "$iam" | scripts/redact-terraform-output.sh)"
[[ "$out" == "$iam" ]] || fail "an IAM action or an ARN without an id changed: $out"

# 3d. The id is known from the start (STAGE_API_IDS), so a line that carries it alone is redacted
#     even before Terraform prints any [id=...] line.
out="$(printf 'standalone %s here\nUPPER %s here\n' "$id" "$upper_id" | STAGE_API_IDS="$id" scripts/redact-terraform-output.sh)"
assert_no_id "$out" 'seeded id'
grep -Fq 'standalone *** here' <<<"$out" || fail 'seeded id: not redacted as expected'
# A seed that is not an id is ignored.
out="$(printf 'plain text\n' | STAGE_API_IDS='a; rm -rf x' scripts/redact-terraform-output.sh)"
[[ "$out" == 'plain text' ]] || fail 'a bad seed changed the output'

# 3e. Long lines stay linear: 200 KB of letters and digits, with and without a host name, within 20 s.
long="$(head -c 200000 /dev/zero | tr '\0' 'a')"
SECONDS=0
printf '%s\n' "$long" | scripts/redact-terraform-output.sh >/dev/null
printf '%s.execute-api.us-east-1.amazonaws.com %s\n' "$long" "$long" | scripts/redact-terraform-output.sh >/dev/null
[[ "$SECONDS" -lt 20 ]] || fail "long lines took $SECONDS seconds"

# 4. Output without an id is unchanged, byte for byte.
plain=$'Terraform has been successfully initialized!\nNo changes. Your infrastructure matches the configuration.'
out="$(printf '%s\n' "$plain" | scripts/redact-terraform-output.sh)"
[[ "$out" == "$plain" ]] || fail 'plain output changed'

# 5. run-redacted.sh keeps the exit status of the command, redacts, and writes the log.
log="$workdir/terraform.log"
set +e
scripts/run-redacted.sh "$log" bash -c "echo 'aws_apigatewayv2_api.api: Creation complete after 1s [id=$id]'; echo 'Error: boom for $id' >&2; exit 3" >"$workdir/stdout" 2>&1
status=$?
set -e
[[ "$status" -eq 3 ]] || fail "run-redacted.sh returned $status instead of 3"
assert_no_id "$(cat "$workdir/stdout")" 'run-redacted stdout'
assert_no_id "$(cat "$log")" 'run-redacted log'
grep -Fq 'Error: boom for ***' "$log" || fail 'run-redacted.sh: stderr was not captured and redacted'

# 6. The post-run check passes on a redacted log and fails on a leaked id or host.
cat > "$workdir/aws" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "${FAKE_IDS:-}"
FAKE
chmod +x "$workdir/aws"
export AWS_CLI="$workdir/aws"
export FAKE_IDS="$id"

scripts/check-terraform-log-redaction.sh stage-certlab-api us-east-1 "$log" >/dev/null || fail 'the check failed on a redacted log'
printf 'leak %s here\n' "$id" > "$workdir/leaked.log"
if scripts/check-terraform-log-redaction.sh stage-certlab-api us-east-1 "$workdir/leaked.log" >"$workdir/check-out" 2>&1; then fail 'the check passed on a leaked id'; fi
assert_no_id "$(cat "$workdir/check-out")" 'the check output'
printf 'url https://zzz999yyy8.execute-api.us-east-1.amazonaws.com/\n' > "$workdir/leaked-host.log"
if scripts/check-terraform-log-redaction.sh stage-certlab-api us-east-1 "$workdir/leaked-host.log" >/dev/null 2>&1; then fail 'the check passed on a leaked host'; fi
scripts/check-terraform-log-redaction.sh stage-certlab-api us-east-1 "$workdir/missing.log" >/dev/null || fail 'the check failed when there is no log'

# The check is case insensitive and knows fips hosts and encoded paths.
for leak in "upper $(printf '%s' "$id" | tr 'a-z' 'A-Z') here" 'url https://zzz999yyy8.EXECUTE-API-FIPS.us-east-1.amazonaws.com/' 'arn%3Aaws%3Aapigateway%3Aus-east-1%3A%3A%2Fapis%2Fzzz999yyy8' '~ "ApiId" = "zzz999yyy8" -> "***"' '~ "ApiId" = "***" -> "qqq111www2"'; do
  printf '%s\n' "$leak" > "$workdir/leak-form.log"
  if scripts/check-terraform-log-redaction.sh stage-certlab-api us-east-1 "$workdir/leak-form.log" >"$workdir/check-out" 2>&1; then fail "the check passed on: $leak"; fi
  assert_no_id "$(cat "$workdir/check-out")" 'the check output'
done
printf 'redacted https://***.execute-api.us-east-1.amazonaws.com/ and /apis/*** and %%2Fapis%%2F*** and "ApiId" = "***" -> "***"\n' > "$workdir/clean.log"
scripts/check-terraform-log-redaction.sh stage-certlab-api us-east-1 "$workdir/clean.log" >/dev/null || fail 'the check failed on a redacted log'

# 7. mask-stage-api.sh hands the id to the next steps through GITHUB_ENV, and prints no id.
env_file="$workdir/github-env"
: > "$env_file"
out="$(GITHUB_ENV="$env_file" scripts/mask-stage-api.sh stage-certlab-api us-east-1)"
grep -Fxq "STAGE_API_IDS=$id" "$env_file" || fail 'mask-stage-api.sh did not export the id for the filter'
if grep -v '^::add-mask::' <<<"$out" | grep -Fq -- "$id"; then fail 'mask-stage-api.sh printed the id outside add-mask'; fi
: > "$env_file"
FAKE_IDS="" GITHUB_ENV="$env_file" scripts/mask-stage-api.sh stage-certlab-api us-east-1 >/dev/null
[[ ! -s "$env_file" ]] || fail 'mask-stage-api.sh exported an id when there is no API'


printf 'Redaction tests passed.\n'
