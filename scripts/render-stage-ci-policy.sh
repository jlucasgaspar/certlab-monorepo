#!/usr/bin/env bash
# Renders the IAM documents of the stage CI role from infra/modules/github-oidc, with the
# placeholders <account-id> and <state-bucket> instead of private values
# (docs/github-oidc-runbook.md#generate-the-policy-documents).
#
#   scripts/render-stage-ci-policy.sh            prints the inline permission policy
#   scripts/render-stage-ci-policy.sh --trust    prints the trust policy
#
# It never contacts AWS and needs no credentials. A throwaway root calls the module with the same
# arguments as infra/envs/stage, read from that root, and `terraform test` applies it with the AWS
# provider pointed at a closed local port and every managed resource overridden, so no API call is
# made. Only the AWS caller identity is overridden with the placeholder account ID; the two
# aws_iam_policy_document data sources are computed by the provider pinned in
# infra/envs/stage/.terraform.lock.hcl. `terraform init` downloads that provider from the registry
# unless TF_PLUGIN_CACHE_DIR already holds it.

set -euo pipefail

document=permissions
case "${1:-}" in
  '') ;;
  --trust) document=trust ;;
  *)
    printf 'Usage: %s [--trust]\n' "$0" >&2
    exit 2
    ;;
esac

repo="$(cd "$(dirname "$0")/.." && pwd -P)"
stage="$repo/infra/envs/stage"

# Reads `<name> = "<value>"` from the stage root and fails unless exactly one line declares it, so a
# renamed or moved argument stops the rendering instead of silently rendering another value.
stage_value() {
  local name="$1" matches
  # Bash 3.2 (macOS) has no mapfile, so the count comes from grep.
  matches="$(sed -nE "s/^[[:space:]]*${name}[[:space:]]*=[[:space:]]*\"([^\"]+)\"[[:space:]]*$/\\1/p" "${@:2}")"
  if [[ "$(grep -c . <<<"$matches")" != 1 ]]; then
    printf 'render-stage-ci-policy: expected one literal %s in infra/envs/stage.\n' "$name" >&2
    exit 1
  fi
  printf '%s' "$matches"
}

role_name="$(stage_value role_name "$stage/main.tf")"
github_subject="$(stage_value github_subject "$stage/main.tf")"
state_key="$(stage_value state_key "$stage/main.tf")"
api_name="$(stage_value api_name "$stage"/*.tf)"
api_domain_name="$(stage_value api_domain_name "$stage"/*.tf)"

# The module call of the stage root must pass these arguments, and only these, from the values read
# above. Anything else (a new argument, a computed value) needs this script to be updated.
expected_call='module "github_oidc" {
source = "../../modules/github-oidc"
role_name = "'"$role_name"'"
github_subject = "'"$github_subject"'"
state_bucket_name = var.state_bucket_name
state_key = "'"$state_key"'"
api_name = local.api_name
api_domain_name = local.api_domain_name
}'
actual_call="$(sed -n '/^module "github_oidc" {/,/^}/p' "$stage/main.tf" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+=[[:space:]]+/ = /' | grep -v '^$')"
if [[ "$actual_call" != "$expected_call" ]]; then
  printf 'render-stage-ci-policy: the github_oidc module call in infra/envs/stage/main.tf changed; update this script.\n' >&2
  exit 1
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

cp "$stage/.terraform.lock.hcl" "$work/.terraform.lock.hcl"
mkdir "$work/tests"

cat >"$work/main.tf" <<EOF
terraform {
  required_providers {
    aws = {
      source = "hashicorp/aws"
    }
  }
}

# Offline: fake keys, no account lookup, and the only services the module could call point to a
# closed local port.
provider "aws" {
  region                      = "us-east-1"
  access_key                  = "offline"
  secret_key                  = "offline"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true

  endpoints {
    iam = "http://127.0.0.1:9"
    sts = "http://127.0.0.1:9"
  }
}

module "github_oidc" {
  source = "$repo/infra/modules/github-oidc"

  role_name         = "$role_name"
  github_subject    = "$github_subject"
  state_bucket_name = "<state-bucket>"
  state_key         = "$state_key"
  api_name          = "$api_name"
  api_domain_name   = "$api_domain_name"
}
EOF

cat >"$work/tests/render.tftest.hcl" <<'EOF'
override_data {
  target = module.github_oidc.data.aws_caller_identity.current
  values = {
    account_id = "<account-id>"
  }
}

# The managed resources are overridden, so no IAM call is made. The documents use only the provider
# ARN, given here in the format IAM returns.
override_resource {
  target = module.github_oidc.aws_iam_openid_connect_provider.github
  values = {
    arn = "arn:aws:iam::<account-id>:oidc-provider/token.actions.githubusercontent.com"
  }
}

override_resource {
  target = module.github_oidc.aws_iam_role.ci
}

override_resource {
  target = module.github_oidc.aws_iam_role_policy.ci
}

run "render" {
  command = apply
}
EOF

export TF_DATA_DIR="$work/.terraform"
terraform -chdir="$work" init -backend=false -input=false -lockfile=readonly >"$work/init.log" 2>&1 ||
  { cat "$work/init.log" >&2; exit 1; }
terraform -chdir="$work" test -json -verbose >"$work/test.jsonl" 2>&1 ||
  { jq -r 'select(."@level" == "error") | ."@message"' "$work/test.jsonl" >&2 2>/dev/null || cat "$work/test.jsonl" >&2; exit 1; }

address="module.github_oidc.data.aws_iam_policy_document.$document"
json="$(jq -r --arg address "$address" \
  'select(.type == "test_state") | .. | objects | select(.address? == $address) | .values.json' \
  "$work/test.jsonl")"

if [[ -z "$json" ]] || ! printf '%s' "$json" | jq -e '.Statement | length > 0' >/dev/null; then
  printf 'render-stage-ci-policy: the %s document was not rendered.\n' "$document" >&2
  exit 1
fi
if printf '%s' "$json" | grep -Eq '[0-9]{12}'; then
  printf 'render-stage-ci-policy: the %s document contains a 12-digit number.\n' "$document" >&2
  exit 1
fi

printf '%s\n' "$json" | jq .
