#!/usr/bin/env bash
# Offline regression of the stage CI permission policies. It renders the managed policies with
# scripts/render-stage-ci-policy.sh (no credentials, no AWS call) and checks that:
# - their union equals the inline policy they replace (LAB-66), statement by statement: effect,
#   actions, resources and conditions (scripts/test/fixtures/stage-ci-inline-policy-before-lab-66.json,
#   compared with scripts/compare-iam-policy.sh). Any added or lost action fails;
# - each document fits the IAM size limit with room for the real bucket name, and the role stays
#   under the default quota of 20 attached policies;
# - sensitive access is exact: iam:PassRole only for the API execution role and only to Lambda, the
#   Terraform state only at its key and lock file, and no IAM action other than reads and that
#   PassRole, so the role cannot change its own permissions;
# - the three alarm statements are exact, PutMetricAlarm only without alarm actions, no other
#   statement grants an SNS or CloudWatch action, and no Allow uses NotAction or NotResource.
# The same checks then run on altered copies of the policies, which must fail.
# It needs terraform and jq; `terraform init` downloads the pinned provider unless
# TF_PLUGIN_CACHE_DIR already holds it.

set -euo pipefail

cd "$(dirname "$0")/../.."

baseline=scripts/test/fixtures/stage-ci-inline-policy-before-lab-66.json
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

policies="$(scripts/render-stage-ci-policy.sh)"

execution_role='arn:aws:iam::<account-id>:role/stage-certlab-api'
state='arn:aws:s3:::<state-bucket>'
alarms='arn:aws:cloudwatch:us-east-1:<account-id>:alarm:stage-certlab-api-*'

expected="$(jq -n --arg role "$execution_role" --arg state "$state" --arg alarms "$alarms" '{
  PassExecutionRoleToLambda: {
    Effect: "Allow", Action: ["iam:passrole"], Resource: [$role],
    Condition: {"StringEquals": {"iam:PassedToService": ["lambda.amazonaws.com"]}}
  },
  ListStateKey: {
    Effect: "Allow", Action: ["s3:listbucket"], Resource: [$state],
    Condition: {"StringEquals": {"s3:prefix": ["envs/stage/terraform.tfstate"]}}
  },
  ReadWriteState: {
    Effect: "Allow", Action: ["s3:getobject", "s3:putobject"],
    Resource: ["\($state)/envs/stage/terraform.tfstate"], Condition: null
  },
  ManageStateLock: {
    Effect: "Allow", Action: ["s3:deleteobject", "s3:getobject", "s3:putobject"],
    Resource: ["\($state)/envs/stage/terraform.tfstate.tflock"], Condition: null
  },
  ReadApiAlarms: {
    Effect: "Allow", Action: ["cloudwatch:describealarms", "cloudwatch:listtagsforresource"],
    Resource: [$alarms], Condition: null
  },
  WriteApiAlarms: {
    Effect: "Allow", Action: ["cloudwatch:putmetricalarm"], Resource: [$alarms],
    Condition: {"Null": {"cloudwatch:AlarmActions": ["true"]}}
  },
  TagApiAlarms: {
    Effect: "Allow", Action: ["cloudwatch:tagresource", "cloudwatch:untagresource"],
    Resource: [$alarms], Condition: null
  }
}')"

# Prints one line per failed check of the policies object (policy name to document).
report() { # <policies.json>
  jq -s '{Version: "2012-10-17", Statement: [.[0][] | .Statement[]]}' "$1" >"$work/union.json"
  scripts/compare-iam-policy.sh "$baseline" "$work/union.json" >/dev/null 2>&1 ||
    echo 'the union of the managed policies differs from the inline policy they replace'

  jq -r --argjson expected "$expected" '
    def list: if . == null then [] elif type == "array" then . else [.] end;
    def normalize: {
      Effect,
      Action: (.Action | list | map(ascii_downcase) | sort),
      Resource: (.Resource | list | sort),
      Condition: (if .Condition == null then null
        else .Condition | map_values(map_values(list | sort)) end),
      NotAction, NotResource, Principal, NotPrincipal
    } | with_entries(select(.value != null or .key == "Condition"));
    # The IAM service part of an action pattern, with the wildcards * and ? as a regex.
    def service_regex: ascii_downcase | split(":")[0] | gsub("\\?"; ".") | gsub("\\*"; ".*") | "^" + . + "$";
    def reaches($service): $service | test(.);
    [.[] | .Statement[]] as $statements

    | (to_entries[] | select((.value | tojson | gsub("[[:space:]]"; "") | length) + 96 > 6144)
        | "\(.key): larger than the IAM limit of 6,144 characters with the real bucket name"),
      (if length > 20 then "\(length) attached policies exceed the default quota of 20" else empty end),
      ($expected | to_entries[] | .key as $sid | .value as $want
        | [$statements[] | select(.Sid == $sid)] as $found
        | if ($found | length) != 1 then "\($sid): expected one statement, found \($found | length)"
          elif ($found[0] | normalize) != $want then "\($sid): \($found[0] | normalize | tojson) differs from \($want | tojson)"
          else empty end),
      ($statements[] | (.Sid // "<no Sid>") as $sid
        | (if .Effect == "Allow" and (has("NotAction") or has("NotResource"))
            then "\($sid): an Allow statement uses NotAction or NotResource" else empty end),
          (.Action | list[] | ascii_downcase | select(service_regex as $re | "iam" | test($re))
            | select((test("^iam:(get|list)[a-z]+$") or (. == "iam:passrole" and $sid == "PassExecutionRoleToLambda")) | not)
            | "\($sid): \(.) is an IAM action other than a read or the reviewed PassRole"),
          (select($expected | has($sid) | not) | .Action | list[]
            | select(service_regex as $re | ("s3" | test($re)) or ("sns" | test($re)) or ("cloudwatch" | test($re)))
            | "\($sid): \(.) grants an S3, SNS or CloudWatch action outside the reviewed statements"))
  ' "$1"
}

printf '%s\n' "$policies" >"$work/policies.json"
failures="$(report "$work/policies.json")"
if [[ -n "$failures" ]]; then
  printf 'FAIL: %s\n' "$failures" >&2
  printf 'Stage CI policy checks failed.\n' >&2
  exit 1
fi

# Each altered copy must fail the checks above.
must_fail() { # <case> <jq filter that alters the policies object>
  jq "$2" "$work/policies.json" >"$work/altered.json"
  [[ -n "$(report "$work/altered.json")" ]] || { printf 'FAIL: %s was not detected.\n' "$1" >&2; exit 1; }
}
iam=stage-certlab-ci-deploy-iam
must_fail 'an added IAM write action' \
  ".\"$iam\".Statement[0].Action += [\"iam:AttachRolePolicy\"]"
must_fail 'an IAM wildcard' \
  ".\"$iam\".Statement[0].Action += [\"iam:*\"]"
must_fail 'PassRole on any role' \
  "(.\"$iam\".Statement[] | select(.Sid == \"PassExecutionRoleToLambda\") | .Resource) = \"*\""
must_fail 'PassRole without the service condition' \
  "(.\"$iam\".Statement[] | select(.Sid == \"PassExecutionRoleToLambda\")) |= del(.Condition)"
must_fail 'the whole state bucket' \
  '(.["stage-certlab-ci-deploy-state"].Statement[] | select(.Sid == "ReadWriteState") | .Resource) = "arn:aws:s3:::<state-bucket>/*"'
must_fail 'a lost statement' \
  '.["stage-certlab-ci-deploy-alarms"].Statement |= .[1:]'
must_fail 'an SNS action' \
  '.["stage-certlab-ci-deploy-lambda"].Statement[0].Action += ["sns:Publish"]'
must_fail 'an alarm with actions' \
  '(.["stage-certlab-ci-deploy-alarms"].Statement[] | select(.Sid == "WriteApiAlarms")) |= del(.Condition)'
must_fail 'more than 20 attachments' \
  '. as $p | reduce range(21 - length) as $i ($p; . + {"extra-\($i)": $p["stage-certlab-ci-deploy-migration"]})'

printf 'Stage CI policy checks passed (%s managed policies, equivalent to the inline policy).\n' \
  "$(jq length "$work/policies.json")"
