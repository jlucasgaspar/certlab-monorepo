#!/usr/bin/env bash
# Offline regression of the stage CI permission policy for the error alarms (LAB-50). It renders the
# policy with scripts/render-stage-ci-policy.sh (no credentials, no AWS call) and checks that the
# alarm statements keep their scope: the alarm topic only, the alarm name prefix only, alarm actions
# limited to the topic, and no delete, subscribe, unsubscribe or publish action anywhere.
# It needs terraform and jq; `terraform init` downloads the pinned provider unless
# TF_PLUGIN_CACHE_DIR already holds it.

set -euo pipefail

cd "$(dirname "$0")/.."

topic='arn:aws:sns:us-east-1:<account-id>:stage-certlab-api-alarms'
alarms='arn:aws:cloudwatch:us-east-1:<account-id>:alarm:stage-certlab-api-*'

policy="$(scripts/render-stage-ci-policy.sh)"
failures=0

check() { # <description> <jq filter that must output true>
  if [[ "$(jq --arg topic "$topic" --arg alarms "$alarms" "$2" <<<"$policy")" != true ]]; then
    printf 'FAIL: %s\n' "$1" >&2
    failures=$((failures + 1))
  fi
}

# Action and Resource can be a string or a list in a rendered document.
helpers='def list: if type == "array" then . else [.] end;
  def statement($sid): [.Statement[] | select(.Sid == $sid)] | if length == 1 then .[0] else null end;'

check 'ManageApiAlarmTopic names only the alarm topic' "$helpers"'
  statement("ManageApiAlarmTopic") | . != null and (.Resource | list) == [$topic]'
check 'ManageApiAlarmTopic has no delete, subscription or publish action' "$helpers"'
  statement("ManageApiAlarmTopic") | (.Action | list | sort) == ["sns:CreateTopic", "sns:GetTopicAttributes",
    "sns:ListTagsForResource", "sns:SetTopicAttributes", "sns:TagResource", "sns:UntagResource"]'
check 'ReadApiAlarms and TagApiAlarms name only the alarm prefix' "$helpers"'
  [statement("ReadApiAlarms"), statement("TagApiAlarms")] | all(. != null and (.Resource | list) == [$alarms])'
check 'WriteApiAlarms allows only PutMetricAlarm on the alarm prefix' "$helpers"'
  statement("WriteApiAlarms") | . != null and (.Action | list) == ["cloudwatch:PutMetricAlarm"]
    and (.Resource | list) == [$alarms]'
check 'WriteApiAlarms limits every alarm action to the alarm topic' "$helpers"'
  statement("WriteApiAlarms") | .Condition == {"ForAllValues:StringEquals": {"cloudwatch:AlarmActions": $topic}}
    or .Condition == {"ForAllValues:StringEquals": {"cloudwatch:AlarmActions": [$topic]}}'
check 'No statement grants an SNS delete, subscription or publish action, or a CloudWatch alarm delete' "$helpers"'
  [.Statement[] | .Action | list[]] | all(test("^(sns:(DeleteTopic|Subscribe|Unsubscribe|Publish|\\*)|cloudwatch:(DeleteAlarms|\\*))$") | not)'
check 'No other statement names the alarm topic or the alarm prefix' "$helpers"'
  [.Statement[] | select(.Sid | IN("ManageApiAlarmTopic", "ReadApiAlarms", "WriteApiAlarms", "TagApiAlarms") | not)
    | .Resource | list[] | select(. == $topic or . == $alarms)] | length == 0'

if ((failures > 0)); then
  printf '%d stage CI policy check(s) failed.\n' "$failures" >&2
  exit 1
fi
printf 'Stage CI policy checks passed.\n'
