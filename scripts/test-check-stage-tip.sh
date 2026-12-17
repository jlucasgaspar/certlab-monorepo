#!/usr/bin/env bash
# Offline test of scripts/check-stage-tip.sh against a local Git repository. It needs only git: no
# network, no token and no stage access.

set -euo pipefail

cd "$(dirname "$0")/.."
check="$PWD/scripts/check-stage-tip.sh"

workdir="$(mktemp -d)"
trap 'rm -rf "$workdir"' EXIT

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

repo="$workdir/repo"
git init -q -b main "$repo"
commit() {
  git -C "$repo" -c user.name=test -c user.email=test@example.invalid -c commit.gpgsign=false \
    commit -q --allow-empty -m "$1"
  git -C "$repo" rev-parse HEAD
}
old="$(commit first)"
tip="$(commit second)"

# Runs the check and keeps its exit status, output, GITHUB_OUTPUT and GITHUB_STEP_SUMMARY.
run() {
  : >"$workdir/output"
  : >"$workdir/summary"
  set +e
  GITHUB_OUTPUT="$workdir/output" GITHUB_STEP_SUMMARY="$workdir/summary" \
    "$check" "$@" >"$workdir/log" 2>&1
  status=$?
  set -e
}

for before in migration apply; do
  for event in push workflow_dispatch; do
    run "$repo" "$event" "$tip" "$before"
    [[ $status -eq 0 ]] || fail "$event at the tip, before the $before: exit $status"
    [[ "$(cat "$workdir/output")" == "current=true" ]] || fail "$event at the tip: no current=true"
    [[ ! -s "$workdir/summary" ]] || fail "$event at the tip: wrote to the summary"
  done

  run "$repo" push "$old" "$before"
  [[ $status -eq 0 ]] || fail "superseded push before the $before: exit $status"
  [[ ! -s "$workdir/output" ]] || fail "superseded push before the $before: wrote an output"
  grep -q "^::warning::main is at $tip, not at $old\." "$workdir/log" ||
    fail "superseded push before the $before: no warning"
  grep -q "superseded by \`$tip\`" "$workdir/summary" ||
    fail "superseded push before the $before: no summary line"

  run "$repo" workflow_dispatch "$old" "$before"
  [[ $status -eq 1 ]] || fail "superseded dispatch before the $before: exit $status"
  grep -q "^::error::main is at $tip, not at $old, .* Not running the $before\.$" "$workdir/log" ||
    fail "superseded dispatch before the $before: no error"
  [[ ! -s "$workdir/output" ]] || fail "superseded dispatch before the $before: wrote an output"
done

run "$repo" push "$old" migration
grep -q "^- Not migrated or applied: superseded by" "$workdir/summary" ||
  fail "before the migration: wrong summary line"
run "$repo" push "$old" apply
grep -q "^- Migrated, not applied: superseded by" "$workdir/summary" ||
  fail "before the apply: wrong summary line"

for event in push workflow_dispatch; do
  run "$workdir/missing" "$event" "$tip" migration
  [[ $status -eq 1 ]] || fail "unreadable tip on $event: exit $status"
  grep -qx "::error::Could not read the tip of main." "$workdir/log" ||
    fail "unreadable tip on $event: no error"
  [[ ! -s "$workdir/output" ]] || fail "unreadable tip on $event: wrote an output"
done

run "$repo" push "$tip" deploy
[[ $status -eq 2 ]] || fail "unknown write: exit $status"

echo "check-stage-tip: all cases passed"
