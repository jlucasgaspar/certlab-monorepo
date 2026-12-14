#!/usr/bin/env bash
# Digest of a saved plan, so a manual apply runs only the plan that the maintainer reviewed
# (docs/stage-api-deploy.md#reviewed-plan-digest). Reads the JSON of the plan
# (`terraform show -json tfplan`) and prints an HMAC-SHA256 of the revision and of the plan
# changes: every resource change other than no-op, every move (previous_address) and import, also
# with a no-op action, with addresses, actions and values, and the output changes. Two plans of the
# same revision with the same changes have the same digest; any difference, also in a value or in
# the revision, changes it.
#
# The key is STAGE_PLAN_DIGEST_KEY, a secret of the GitHub Environment `stage`. The plan holds
# private values (the account ID in ARNs), so a plain hash printed in the public log could be
# brute-forced; the key prevents that. The digest itself is safe to print.
#
#   scripts/stage-plan-digest.sh <revision> <plan.json>              prints the digest
#   scripts/stage-plan-digest.sh <revision> <plan.json> <expected>   also fails unless it equals <expected>

set -euo pipefail

if [[ $# -lt 2 || $# -gt 3 ]]; then
  printf 'Usage: %s <revision> <plan.json> [expected-digest]\n' "$0" >&2
  exit 2
fi

revision="$1"
plan="$2"
if [[ ! "$revision" =~ ^[0-9a-f]{40}$ ]]; then
  printf 'Plan digest: the revision must be a full commit SHA.\n' >&2
  exit 2
fi

if [[ -z "${STAGE_PLAN_DIGEST_KEY:-}" ]]; then
  printf 'Plan digest: STAGE_PLAN_DIGEST_KEY is not set.\n' >&2
  exit 1
fi

changes="$(jq -S -c --arg revision "$revision" '{
  revision: $revision,
  resource_changes: [(.resource_changes // [])[]
    | select(.change.actions != ["no-op"] or .previous_address != null or .change.importing != null)],
  output_changes: (.output_changes // {})
}' "$plan")" || {
  printf 'Plan digest: could not read %s as JSON.\n' "$plan" >&2
  exit 1
}

digest="$(python3 -I -c '
import hashlib, hmac, os, sys
key = os.environ["STAGE_PLAN_DIGEST_KEY"].encode()
print(hmac.new(key, sys.stdin.buffer.read(), hashlib.sha256).hexdigest())
' <<<"$changes")"

printf '%s\n' "$digest"

if [[ $# -eq 3 && "$3" != "$digest" ]]; then
  printf 'Plan digest: this plan differs from the reviewed plan (expected %s).\n' "${3:-nothing}" >&2
  printf 'Run without apply, review that plan, then dispatch with apply and its digest.\n' >&2
  exit 1
fi
