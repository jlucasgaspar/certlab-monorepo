#!/usr/bin/env bash
# Deterministic Terraform checks: formatting, then init without a backend, validate and the offline
# tests (mocked provider) for every root.
# Needs the Terraform version pinned in infra/.terraform-version. It never contacts AWS.
# Each root is initialized in a throwaway data directory, so a local, Git-ignored backend setup
# (backend.tf and .terraform from a real `terraform init`) cannot make the check reach AWS.

set -euo pipefail

cd "$(dirname "$0")/.."

data_dir="$(mktemp -d)"
data_dir="$(cd "$data_dir" && pwd -P)"
trap 'rm -rf "$data_dir"' EXIT

expected="$(tr -d '[:space:]' < infra/.terraform-version)"
actual="$(terraform version | sed -n '1s/^Terraform v//p')"

if [[ "$actual" != "$expected" ]]; then
  printf 'Terraform %s is required (infra/.terraform-version), found %s.\n' "$expected" "${actual:-none}" >&2
  exit 1
fi

terraform fmt -check -recursive -diff infra

for root in infra/bootstrap/*/ infra/envs/*/; do
  printf '==> %s\n' "$root"
  export TF_DATA_DIR="$data_dir/$(basename "$(dirname "$root")")-$(basename "$root")"
  terraform -chdir="$root" init -backend=false -input=false -lockfile=readonly
  terraform -chdir="$root" validate
  # Offline tests with a mocked provider (no credentials), for roots that have them.
  if [[ -d "$root/tests" ]]; then
    terraform -chdir="$root" test
  fi
done

printf 'Terraform validation passed.\n'
