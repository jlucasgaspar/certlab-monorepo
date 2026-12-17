#!/usr/bin/env bash
# Checks that the revision of a `Stage Terraform` run is still the tip of `main`, right before a write
# to stage (docs/stage-api-deploy.md#triggers). The workflow runs it twice: before the migration and
# again right before the apply, because `main` can advance while the migration runs.
#
#   scripts/check-stage-tip.sh <repository-url> <event> <revision> <before>
#
# <before> is `migration` or `apply`, the write that follows. When the revision is the tip, it writes
# `current=true` to GITHUB_OUTPUT. When it is not, a push run passes with a warning and a line in the
# job summary, and the next write is skipped (the run of the newer commit deploys it); any other event
# fails. A tip that cannot be read fails on every event. The repository is public, so the read needs
# no token. scripts/test-check-stage-tip.sh tests it against a local repository.

set -euo pipefail

if [[ $# -ne 4 || ! "$4" =~ ^(migration|apply)$ ]]; then
  printf 'Usage: %s <repository-url> <event> <revision> <migration|apply>\n' "$0" >&2
  exit 2
fi
repository="$1"
event="$2"
revision="$3"
before="$4"

tip="$(git ls-remote --exit-code "${repository}" refs/heads/main 2>/dev/null | cut -f1)" || tip=''
if [[ ! "${tip}" =~ ^[0-9a-f]{40}$ ]]; then
  echo "::error::Could not read the tip of main."
  exit 1
fi
if [[ "${tip}" == "${revision}" ]]; then
  echo "current=true" >>"${GITHUB_OUTPUT}"
  exit 0
fi
if [[ "${event}" != push ]]; then
  echo "::error::main is at ${tip}, not at ${revision}, the revision of this run. Not running the ${before}."
  exit 1
fi
if [[ "${before}" == migration ]]; then
  echo "::warning::main is at ${tip}, not at ${revision}. Not migrated and not applied; confirm that the run of ${tip} deploys it."
  echo "- Not migrated or applied: superseded by \`${tip}\`" >>"${GITHUB_STEP_SUMMARY}"
else
  echo "::warning::main is at ${tip}, not at ${revision}. Migrated but not applied; confirm that the run of ${tip} deploys it."
  echo "- Migrated, not applied: superseded by \`${tip}\`" >>"${GITHUB_STEP_SUMMARY}"
fi
