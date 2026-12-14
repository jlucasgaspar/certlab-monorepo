#!/usr/bin/env bash
# Deletion guard of the Stage Terraform workflow (docs/stage-api-deploy.md#deletion-guard).
# Reads the JSON of a saved plan (`terraform show -json tfplan`) and fails before the apply when:
#   - any resource change has an action other than no-op, create, read, update or forget, which
#     blocks "delete" alone and both replace orders, in the root module and in child modules;
#   - a change is "forget" and the run is not a manual dispatch;
#   - a resource that only the administrator changes in the console (the CI federation in
#     module.github_oidc and the execution role of the API) has a change other than no-op or
#     forget: that is drift, and the CI role could not apply it anyway;
#   - the plan is incomplete, errored, has deferred changes, or is not the expected JSON.
# It prints only resource addresses and actions, never values.
#
#   scripts/check-stage-plan.sh <push|workflow_dispatch> <plan.json>

set -euo pipefail

if [[ $# -ne 2 ]]; then
  printf 'Usage: %s <push|workflow_dispatch> <plan.json>\n' "$0" >&2
  exit 2
fi

event="$1"
plan="$2"

case "$event" in
  push) allow_forget=false ;;
  workflow_dispatch) allow_forget=true ;;
  *)
    printf 'Plan guard: unknown event %s, expected push or workflow_dispatch.\n' "$event" >&2
    exit 2
    ;;
esac

# Each line of the output is one finding, already worded for the log.
findings="$(jq -r --argjson allow_forget "$allow_forget" '
  def protected:
    test("^module\\.github_oidc\\.") or . == "aws_iam_role.api_execution" or . == "aws_iam_role_policy.api_execution";

  if type != "object" or (.format_version | type) != "string" then
    "not the JSON of a saved plan"
  elif .errored == true then
    "the plan is errored"
  elif .complete == false then
    "the plan is incomplete"
  elif (.deferred_changes // []) | length > 0 then
    "the plan has deferred changes"
  elif (.resource_changes // []) | type != "array" then
    "resource_changes is not a list"
  else
    (.resource_changes // [])[]
    | (.address | tostring) as $address
    | (.change.actions // null) as $actions
    | ($address + (if (.deposed // "") == "" then "" else " (deposed)" end)) as $label
    | if ($actions | type) != "array" or ($actions | length) == 0 or any($actions[]; type != "string") then
        "\($label): no valid actions"
      else
        ($actions | join(",")) as $joined
        | if $actions == ["forget"] then
            if $allow_forget then empty else "\($label): forget is allowed only on manual dispatch" end
          elif ($actions | length) != 1 or ($actions[0] | IN("no-op", "create", "read", "update") | not) then
            "\($label): \($joined)"
          elif .mode == "managed" and ($address | protected) and $actions != ["no-op"] then
            "\($label): \($joined) of a resource managed in the console"
          else
            empty
          end
      end
  end
' "$plan")" || {
  printf 'Plan guard: could not read %s as JSON.\n' "$plan" >&2
  exit 1
}

if [[ -n "$findings" ]]; then
  {
    printf 'Plan guard: blocked before the apply (event %s).\n' "$event"
    sed 's/^/  /' <<<"$findings"
    printf 'See docs/stage-api-deploy.md#automatic-deploy-runbook.\n'
  } >&2
  exit 1
fi

count="$(jq '[(.resource_changes // [])[] | select(.change.actions != ["no-op"])] | length' "$plan")"
printf 'Plan guard: pass (%s planned changes, event %s).\n' "$count" "$event"
