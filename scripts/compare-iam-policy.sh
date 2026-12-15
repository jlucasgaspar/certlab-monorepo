#!/usr/bin/env bash
# Compares two IAM policy documents by meaning, not by text: statements are matched by Sid, and
# the order of statements, actions, resources and condition values is ignored, as is a single value
# written as a string instead of a one-element list. Effect, principals, actions, resources and
# conditions must match exactly. Each file must hold exactly one JSON policy document, otherwise the
# comparison fails. Prints the normalized difference and fails when they differ; in that output,
# every 12-digit number is shown as <12-digit-id>, every stage state bucket name as <state-bucket>
# and any other bucket in an S3 ARN as <bucket>, so no private value is printed
# (docs/github-oidc-runbook.md#verify-the-policy-in-the-console).
#
#   scripts/compare-iam-policy.sh <expected.json> <actual.json>

set -euo pipefail

if [[ $# -ne 2 ]]; then
  printf 'Usage: %s <expected.json> <actual.json>\n' "$0" >&2
  exit 2
fi

normalize='
def list: if type == "array" then sort else [.] end;
def principal: if type == "object" then with_entries(.value |= list) else . end;
if (.Statement | type) != "array" then error("Statement must be a list") else . end
| if ([.Statement[].Sid] | length) != ([.Statement[].Sid] | unique | length)
  then error("every statement needs a unique Sid") else . end
| {
    Version,
    Statement: (.Statement | map(
      with_entries(
        if (.key | IN("Action", "NotAction", "Resource", "NotResource")) then .value |= list
        elif (.key | IN("Principal", "NotPrincipal")) then .value |= principal
        elif .key == "Condition" then .value |= with_entries(.value |= with_entries(.value |= list))
        else . end
      )
    ) | sort_by(.Sid))
  }
'

# Exactly one JSON document per file, and it is an object with a Statement list. An empty file,
# two documents or invalid JSON fails here instead of comparing as equal.
read_policy() {
  if ! jq -e -s 'length == 1 and (.[0] | type == "object")' "$1" >/dev/null 2>&1; then
    printf 'compare-iam-policy: %s must hold exactly one JSON policy document.\n' "$1" >&2
    exit 1
  fi
  jq -S "$normalize" "$1"
}

expected="$(read_policy "$1")"
actual="$(read_policy "$2")"

if [[ "$expected" == "$actual" ]]; then
  printf 'IAM policies are equivalent (%s statements).\n' "$(jq '.Statement | length' <<<"$expected")"
  exit 0
fi

printf 'IAM policies differ (normalized, - expected, + actual):\n' >&2
diff <(printf '%s\n' "$expected") <(printf '%s\n' "$actual") |
  sed -E 's/[0-9]{12}/<12-digit-id>/g; s/stage-certlab-tfstate-[A-Za-z0-9-]+/<state-bucket>/g; s#arn:aws:s3:::[^/"<]+#arn:aws:s3:::<bucket>#g' >&2 || true
exit 1
