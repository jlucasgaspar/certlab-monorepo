#!/usr/bin/env bash
# Runs a command, redacts its output with scripts/redact-terraform-output.sh and appends the
# redacted output to a log file. The exit status is the command's, or the filter's if it fails.
#
#   scripts/run-redacted.sh <log-file> <command> [args...]

set -euo pipefail

if [[ $# -lt 2 ]]; then
  printf 'Usage: %s <log-file> <command> [args...]\n' "$0" >&2
  exit 2
fi

log_file="$1"
shift

"$@" 2>&1 | "$(dirname "$0")/redact-terraform-output.sh" | tee -a "$log_file"
