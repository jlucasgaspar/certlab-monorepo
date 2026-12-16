#!/usr/bin/env bash
# Offline regression of the stage CI permission policy for the error alarms (LAB-50). It renders the
# policy with scripts/render-stage-ci-policy.sh (no credentials, no AWS call) and checks that:
# - the four alarm statements are Allow statements with exactly the expected actions, resources and
#   condition;
# - no other statement can grant an SNS or CloudWatch action, by name or by wildcard, and no Allow
#   statement uses NotAction or NotResource.
# It needs terraform and jq; `terraform init` downloads the pinned provider unless
# TF_PLUGIN_CACHE_DIR already holds it.

set -euo pipefail

cd "$(dirname "$0")/.."

policy="$(scripts/render-stage-ci-policy.sh)"

expected="$(jq -n \
  --arg topic 'arn:aws:sns:us-east-1:<account-id>:stage-certlab-api-alarms' \
  --arg alarms 'arn:aws:cloudwatch:us-east-1:<account-id>:alarm:stage-certlab-api-*' '{
  ManageApiAlarmTopic: {
    Effect: "Allow",
    Action: ["sns:CreateTopic", "sns:GetTopicAttributes", "sns:ListTagsForResource",
      "sns:SetTopicAttributes", "sns:TagResource", "sns:UntagResource"],
    Resource: [$topic],
    Condition: null
  },
  ReadApiAlarms: {
    Effect: "Allow",
    Action: ["cloudwatch:DescribeAlarms", "cloudwatch:ListTagsForResource"],
    Resource: [$alarms],
    Condition: null
  },
  WriteApiAlarms: {
    Effect: "Allow",
    Action: ["cloudwatch:PutMetricAlarm"],
    Resource: [$alarms],
    Condition: {"ForAllValues:StringEquals": {"cloudwatch:AlarmActions": [$topic]}}
  },
  TagApiAlarms: {
    Effect: "Allow",
    Action: ["cloudwatch:TagResource", "cloudwatch:UntagResource"],
    Resource: [$alarms],
    Condition: null
  }
}')"

# Action, Resource and condition values can be a string or a list in a rendered document, so both
# sides are normalized to sorted lists. IAM matches action names without regard to case, so actions
# are compared in lower case.
report="$(jq -r --argjson expected "$expected" '
  def list: if . == null then [] elif type == "array" then . else [.] end;
  def normalize: {
    Effect,
    Action: (.Action | list | map(ascii_downcase) | sort),
    Resource: (.Resource | list | sort),
    Condition: (if .Condition == null then null
      else .Condition | map_values(map_values(list | sort)) end),
    NotAction, NotResource, Principal, NotPrincipal
  } | with_entries(select(.value != null or .key == "Condition"));
  # True when an action pattern (with IAM wildcards * and ?) can match an SNS or CloudWatch action.
  def reaches_alarm_services:
    (ascii_downcase | split(":")[0] | gsub("\\?"; ".") | gsub("\\*"; ".*")) as $service
    | ("sns" | test("^" + $service + "$")) or ("cloudwatch" | test("^" + $service + "$"));

  (.Statement | map({key: (.Sid // ""), value: .}) | group_by(.key)
    | map(select(length > 1) | "duplicate statement Sid \(.[0].key)")[]),
  ($expected | to_entries[] | .key as $sid | .value as $want
    | [$policy.Statement[] | select(.Sid == $sid)] as $found
    | if ($found | length) != 1 then "\($sid): expected one statement, found \($found | length)"
      elif ($found[0] | normalize) != ($want | .Action |= (map(ascii_downcase) | sort)) then "\($sid): \($found[0] | normalize | tojson) differs from \($want | tojson)"
      else empty end),
  (.Statement[] | select((.Sid // "") as $sid | $expected | has($sid) | not)
    | (.Sid // "<no Sid>") as $sid
    | (if .Effect == "Allow" and (has("NotAction") or has("NotResource"))
        then "\($sid): an Allow statement uses NotAction or NotResource" else empty end),
      (.Action | list[] | select(reaches_alarm_services)
        | "\($sid): \(.) grants an SNS or CloudWatch action outside the alarm statements"))
' --argjson policy "$policy" <<<"$policy")"

if [[ -n "$report" ]]; then
  printf 'FAIL: %s\n' "$report" >&2
  printf 'Stage CI policy checks failed.\n' >&2
  exit 1
fi
printf 'Stage CI policy checks passed.\n'
