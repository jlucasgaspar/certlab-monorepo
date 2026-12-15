#!/usr/bin/env bash
# Compares two IAM policy documents by meaning, not by text: statements are matched by Sid, and
# the order of statements, actions, resources and condition values is ignored, as is a single value
# written as a string instead of a one-element list. Effect, principals, actions, resources and
# conditions must match exactly. Each file must hold exactly one JSON policy document, otherwise the
# comparison fails. Prints the normalized difference and fails when they differ
# (docs/github-oidc-runbook.md#verify-the-policy-in-the-console).
#
# Every line of the difference goes through the same mask, which is also available on its own for
# other output, such as AWS CLI errors. It first runs scripts/redact-terraform-output.sh, which
# replaces the HTTP API id shapes it knows with ***. Then bucket names in S3 ARNs become <bucket>,
# stage state bucket names become <state-bucket>, and any remaining 12-digit number becomes
# <12-digit-id>. The bucket rules run before the number rule, so a bucket name is hidden whole even
# when it contains digits. The mask only knows these shapes, so a difference can still show another
# private value: treat the output after a difference as private.
#
#   scripts/compare-iam-policy.sh <expected.json> <actual.json>
#   <command> 2>&1 | scripts/compare-iam-policy.sh --mask

set -euo pipefail

redact_api_ids="$(dirname "${BASH_SOURCE[0]}")/redact-terraform-output.sh"

mask() {
  "$redact_api_ids" | sed -E \
    -e 's#arn:aws:s3:::[a-z0-9][a-z0-9.-]*#arn:aws:s3:::<bucket>#g' \
    -e 's/stage-certlab-tfstate-[a-z0-9]+/<state-bucket>/g' \
    -e 's/[0-9]{12}/<12-digit-id>/g'
}

if [[ $# -eq 1 && "$1" == --mask ]]; then
  mask
  exit 0
fi

if [[ $# -ne 2 ]]; then
  printf 'Usage: scripts/compare-iam-policy.sh <expected.json> <actual.json> | --mask\n' >&2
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
# The first argument names the file in diagnostics, because a path can be private.
read_policy() {
  if ! jq -e -s 'length == 1 and (.[0] | type == "object")' "$2" >/dev/null 2>&1; then
    printf 'compare-iam-policy: the %s file must hold exactly one JSON policy document.\n' "$1" >&2
    exit 1
  fi
  # jq errors quote the offending value, which can be private, so print a fixed message instead.
  if ! jq -S "$normalize" "$2" 2>/dev/null; then
    printf 'compare-iam-policy: the %s file is not a policy document in the expected shape.\n' "$1" >&2
    exit 1
  fi
}

expected="$(read_policy expected "$1")"
actual="$(read_policy actual "$2")"

if [[ "$expected" == "$actual" ]]; then
  printf 'IAM policies are equivalent (%s statements).\n' "$(jq '.Statement | length' <<<"$expected")"
  exit 0
fi

printf 'IAM policies differ (normalized, - expected, + actual):\n' >&2
diff <(printf '%s\n' "$expected") <(printf '%s\n' "$actual") | mask >&2 || true
exit 1
