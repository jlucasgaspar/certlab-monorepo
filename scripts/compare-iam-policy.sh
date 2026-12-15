#!/usr/bin/env bash
# Compares two IAM policy documents by meaning, not by text: statements are matched by Sid, and
# the order of statements, actions, resources and condition values is ignored, as is a single value
# written as a string instead of a one-element list. Effect, principals, actions, resources and
# conditions must match exactly. Prints the normalized difference and fails when they differ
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

expected="$(jq -S "$normalize" "$1")"
actual="$(jq -S "$normalize" "$2")"

if [[ "$expected" == "$actual" ]]; then
  printf 'IAM policies are equivalent (%s statements).\n' "$(jq '.Statement | length' <<<"$expected")"
  exit 0
fi

printf 'IAM policies differ (normalized, - expected, + actual):\n' >&2
diff <(printf '%s\n' "$expected") <(printf '%s\n' "$actual") >&2 || true
exit 1
