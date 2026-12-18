#!/usr/bin/env bash
# Offline test of scripts/check-stage-plan.sh and scripts/stage-plan-digest.sh. It needs terraform and jq, but no credentials and no
# network: the plans come from a throwaway configuration in a temporary directory that uses only the
# built-in terraform_data resource and a local state. Nothing here touches stage. The destructive
# plans are only planned, never applied.

set -euo pipefail

cd "$(dirname "$0")/../.."
guard="$PWD/scripts/check-stage-plan.sh"

workdir="$(mktemp -d)"
trap 'rm -rf "$workdir"' EXIT

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

passes() { # <event> <plan.json> <case>
  "$guard" "$1" "$2" >/dev/null 2>"$workdir/err" || fail "$3: blocked on $1: $(cat "$workdir/err")"
}

blocks() { # <event> <plan.json> <case> <expected text in the error>
  if "$guard" "$1" "$2" >/dev/null 2>"$workdir/err"; then fail "$3: passed on $1"; fi
  grep -qF -- "$4" "$workdir/err" || fail "$3: on $1, missing '$4' in: $(cat "$workdir/err")"
}

both_block() { # <plan.json> <case> <expected text>
  blocks push "$1" "$2" "$3"
  blocks workflow_dispatch "$1" "$2" "$3"
}

# --- Real plans from Terraform ---------------------------------------------------------------

tf="$workdir/tf"
mkdir -p "$tf/child" "$tf/github_oidc"
export TF_IN_AUTOMATION=1 TF_INPUT=0 TF_CLI_CONFIG_FILE=/dev/null
unset TF_CLI_ARGS TF_CLI_ARGS_plan TF_CLI_ARGS_apply

cat >"$tf/child/main.tf" <<'EOF'
variable "v" {}
resource "terraform_data" "inner" { triggers_replace = var.v }
EOF
cat >"$tf/github_oidc/main.tf" <<'EOF'
variable "v" {}
resource "terraform_data" "inner" { input = var.v }
EOF

# Base configuration: main.tf without the blocks named in the first argument, plus the extra
# configuration in the second. Every case plans against the state applied from the full base.
base() { # <blocks to leave out: keep, child, github_oidc> [extra configuration]
  local drop=" $1 "
  {
    cat <<'EOF'
variable "v" { default = "a" }
variable "keep" { default = "x" }
variable "oidc" { default = "a" }
resource "terraform_data" "update" { input = var.v }
resource "terraform_data" "replace_delete_first" { triggers_replace = var.v }
resource "terraform_data" "replace_create_first" {
  triggers_replace = var.v
  lifecycle { create_before_destroy = true }
}
EOF
    [[ "$drop" == *" keep "* ]] || echo 'resource "terraform_data" "keep" { input = var.keep }'
    [[ "$drop" == *" child "* ]] || printf 'module "child" {\n  source = "./child"\n  v      = var.v\n}\n'
    [[ "$drop" == *" github_oidc "* ]] || printf 'module "github_oidc" {\n  source = "./github_oidc"\n  v      = var.oidc\n}\n'
    printf '%s\n' "${2:-}"
  } >"$tf/main.tf"
}

plan_json() { # <name> [terraform plan arguments...]
  local name="$1"
  shift
  terraform -chdir="$tf" plan -no-color -out="$name.tfplan" "$@" >/dev/null || fail "terraform plan $name"
  terraform -chdir="$tf" show -no-color -json "$name.tfplan" >"$workdir/$name.json" || fail "terraform show $name"
}

base ''
terraform -chdir="$tf" init -no-color -backend=false >/dev/null || fail 'terraform init'
terraform -chdir="$tf" apply -no-color -auto-approve >/dev/null || fail 'apply of the throwaway base'

# 1. A plan without changes passes in both modes. It is also the source of the edited fixtures.
plan_json clean
clean="$workdir/clean.json"
edit() { # <name> <jq filter>
  jq "$2" "$clean" >"$workdir/$1.json"
}
passes push "$clean" 'no changes'
passes workflow_dispatch "$clean" 'no changes'

# 2. Create and in-place update pass in both modes. A replace requested by hand is blocked.
base '' 'resource "terraform_data" "added" { input = "y" }'
plan_json create_update -var keep=z
passes push "$workdir/create_update.json" 'create and update'
passes workflow_dispatch "$workdir/create_update.json" 'create and update'
base ''
plan_json forced_replace -replace=terraform_data.keep
both_block "$workdir/forced_replace.json" 'forced replace' 'terraform_data.keep: delete,create'

# 3. Changing v updates "update" in place and replaces the others in both orders, also in a module.
plan_json replaces -var v=b
both_block "$workdir/replaces.json" 'replace, delete first' 'terraform_data.replace_delete_first: delete,create'
both_block "$workdir/replaces.json" 'replace, create first' 'terraform_data.replace_create_first: create,delete'
both_block "$workdir/replaces.json" 'replace in a child module' 'module.child.terraform_data.inner: delete,create'
if grep -qF 'terraform_data.update:' "$workdir/err"; then fail 'an in-place update was reported'; fi

# 4. A resource removed from the configuration is a delete, also a whole child module.
base 'keep child'
plan_json deletes
both_block "$workdir/deletes.json" 'delete' 'terraform_data.keep: delete'
both_block "$workdir/deletes.json" 'delete of a module resource' 'module.child.terraform_data.inner: delete'

# 5. forget (a removed block with destroy = false) is blocked on push, allowed on manual dispatch,
#    also for the console-managed federation module (the documented removal procedure).
base keep 'removed {
  from = terraform_data.keep
  lifecycle { destroy = false }
}'
plan_json forget
blocks push "$workdir/forget.json" 'forget' 'terraform_data.keep: forget is allowed only on manual dispatch'
passes workflow_dispatch "$workdir/forget.json" 'forget'

base github_oidc 'removed {
  from = module.github_oidc
  lifecycle { destroy = false }
}'
plan_json forget_federation
blocks push "$workdir/forget_federation.json" 'forget of the federation' 'module.github_oidc.terraform_data.inner: forget'
passes workflow_dispatch "$workdir/forget_federation.json" 'forget of the federation'

# 6. Any change to a console-managed resource is blocked in both modes, even an in-place update.
base ''
plan_json federation_update -var oidc=b
both_block "$workdir/federation_update.json" 'federation drift' 'module.github_oidc.terraform_data.inner: update of a resource managed in the console'

edit role_update '.resource_changes |= map(if .address == "terraform_data.update" then .address = "aws_iam_role.api_execution" | .change.actions = ["update"] else . end)'
both_block "$workdir/role_update.json" 'execution role drift' 'aws_iam_role.api_execution: update of a resource managed in the console'
edit role_noop '.resource_changes |= map(if .address == "terraform_data.update" then .address = "aws_iam_role_policy.api_execution" else . end)'
passes push "$workdir/role_noop.json" 'execution role without changes'

# The guard protects these addresses by name. A rename in infra/envs/stage must update the guard.
grep -q '^module "github_oidc" {' infra/envs/stage/main.tf || fail 'module.github_oidc is not in infra/envs/stage'
grep -q '^resource "aws_iam_role" "api_execution" {' infra/envs/stage/api.tf || fail 'aws_iam_role.api_execution is not in infra/envs/stage'
grep -q '^resource "aws_iam_role_policy" "api_execution" {' infra/envs/stage/api.tf ||
  fail 'aws_iam_role_policy.api_execution is not in infra/envs/stage'

# 7. The digest of the reviewed plan (scripts/stage-plan-digest.sh).
digest="$PWD/scripts/stage-plan-digest.sh"
rev=0123456789abcdef0123456789abcdef01234567
other_rev=fedcba9876543210fedcba9876543210fedcba98
export STAGE_PLAN_DIGEST_KEY=test-key
base '' 'resource "terraform_data" "added" { input = "y" }'
plan_json reviewed -var keep=z
plan_json reviewed_again -var keep=z
plan_json drifted -var keep=w
reviewed_digest="$("$digest" "$rev" "$workdir/reviewed.json")" || fail 'digest of the reviewed plan'
[[ "$reviewed_digest" =~ ^[0-9a-f]{64}$ ]] || fail "not a digest: $reviewed_digest"
[[ "$("$digest" "$rev" "$workdir/reviewed_again.json")" == "$reviewed_digest" ]] || fail 'the same plan has another digest'
[[ "$("$digest" "$rev" "$workdir/drifted.json")" != "$reviewed_digest" ]] || fail 'a different value has the same digest'
[[ "$("$digest" "$other_rev" "$workdir/reviewed.json")" != "$reviewed_digest" ]] || fail 'another revision has the same digest'
[[ "$(STAGE_PLAN_DIGEST_KEY=other "$digest" "$rev" "$workdir/reviewed.json")" != "$reviewed_digest" ]] || fail 'the key does not change the digest'
"$digest" "$rev" "$workdir/reviewed_again.json" "$reviewed_digest" >/dev/null 2>&1 || fail 'the reviewed plan was refused'
if "$digest" "$rev" "$workdir/drifted.json" "$reviewed_digest" >/dev/null 2>"$workdir/err"; then fail 'a drifted plan was accepted'; fi
grep -qF 'differs from the reviewed plan' "$workdir/err" || fail "no mismatch message: $(cat "$workdir/err")"
if "$digest" "$other_rev" "$workdir/reviewed.json" "$reviewed_digest" >/dev/null 2>&1; then fail 'a plan of another revision was accepted'; fi
if "$digest" "$rev" "$workdir/reviewed.json" '' >/dev/null 2>&1; then fail 'an empty expected digest was accepted'; fi
if STAGE_PLAN_DIGEST_KEY='' "$digest" "$rev" "$workdir/reviewed.json" >/dev/null 2>&1; then fail 'ran without a key'; fi
if "$digest" "$rev" "$workdir/missing.json" >/dev/null 2>&1; then fail 'accepted a missing file'; fi
if "$digest" main "$workdir/reviewed.json" >/dev/null 2>&1; then fail 'accepted a revision that is not a SHA'; fi
if "$digest" "$workdir/reviewed.json" >/dev/null 2>&1; then fail 'accepted a missing revision'; fi
# A pending move has the action no-op but changes the state: it must change the digest.
base keep 'resource "terraform_data" "kept" { input = var.keep }
moved {
  from = terraform_data.keep
  to   = terraform_data.kept
}'
plan_json moved
jq -e '.resource_changes[] | select(.address == "terraform_data.kept") | .change.actions == ["no-op"] and .previous_address == "terraform_data.keep"' \
  "$workdir/moved.json" >/dev/null || fail 'the moved plan does not have a no-op move'
passes push "$workdir/moved.json" 'a move'
[[ "$("$digest" "$rev" "$workdir/moved.json")" != "$("$digest" "$rev" "$clean")" ]] || fail 'a pending move does not change the digest'
# A pending import with the action no-op also changes the digest.
edit importing '.resource_changes[0].change.importing = {"id": "abc"}'
[[ "$("$digest" "$rev" "$workdir/importing.json")" != "$("$digest" "$rev" "$clean")" ]] || fail 'a pending import does not change the digest'
# The digest does not depend on other no-op changes or on the plan timestamp.
jq '.timestamp = "2000-01-01T00:00:00Z" | .resource_changes += [{"address": "x.y", "change": {"actions": ["no-op"]}}]' \
  "$workdir/reviewed.json" >"$workdir/reviewed_noise.json"
[[ "$("$digest" "$rev" "$workdir/reviewed_noise.json")" == "$reviewed_digest" ]] || fail 'no-op changes or the timestamp change the digest'
unset STAGE_PLAN_DIGEST_KEY

# --- Edge cases of the JSON ------------------------------------------------------------------

edit deposed '.resource_changes += [{"address": "terraform_data.keep", "mode": "managed", "deposed": "abc12345", "change": {"actions": ["delete"]}}]'
both_block "$workdir/deposed.json" 'deposed object' 'terraform_data.keep (deposed): delete'

edit unknown_action '.resource_changes[0].change.actions = ["create-then-forget"]'
both_block "$workdir/unknown_action.json" 'unknown action' 'create-then-forget'

edit no_actions '.resource_changes[0].change |= del(.actions)'
both_block "$workdir/no_actions.json" 'missing actions' 'no valid actions'

edit empty_actions '.resource_changes[0].change.actions = []'
both_block "$workdir/empty_actions.json" 'empty actions' 'no valid actions'

edit errored '.errored = true'
both_block "$workdir/errored.json" 'errored plan' 'the plan is errored'

edit incomplete '.complete = false'
both_block "$workdir/incomplete.json" 'incomplete plan' 'the plan is incomplete'

edit deferred '.deferred_changes = [{"reason": "provider_config_unknown"}]'
both_block "$workdir/deferred.json" 'deferred changes' 'the plan has deferred changes'

edit not_a_plan '{"hello": "world"}'
both_block "$workdir/not_a_plan.json" 'not a plan' 'not the JSON of a saved plan'

edit no_resources 'del(.resource_changes)'
passes push "$workdir/no_resources.json" 'plan without resources'

printf 'not json' >"$workdir/garbage.json"
both_block "$workdir/garbage.json" 'not JSON' 'could not read'
both_block "$workdir/missing.json" 'missing file' 'could not read'

# --- Usage ----------------------------------------------------------------------------------

if "$guard" >/dev/null 2>&1; then fail 'accepted missing arguments'; fi
if "$guard" pull_request "$clean" >/dev/null 2>&1; then fail 'accepted an unknown event'; fi
if "$guard" schedule "$clean" >/dev/null 2>&1; then fail 'accepted the schedule event'; fi

# The guard prints addresses and actions only, never planned values.
blocks push "$workdir/replaces.json" 'values' 'delete,create'
if grep -q '"b"\|input\|triggers_replace' "$workdir/err"; then fail 'printed planned values'; fi

printf 'Plan guard tests passed.\n'
