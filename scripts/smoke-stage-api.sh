#!/usr/bin/env bash
# Smoke test of the stage API after an apply (docs/stage-api-deploy.md#automatic-deploy-runbook).
# Calls GET <base-url>/health and passes only on status 200, the body {"status":"ok"} and an
# X-Request-ID header. Retries a failed attempt, then fails. It never prints the URL or the body:
# the base URL comes from `terraform output -raw api_url` and the workflow masks it first.
# On success it prints the request id, so the call can be found in CloudWatch Logs.
#
#   scripts/smoke-stage-api.sh <https-base-url>
#
# SMOKE_ATTEMPTS (default 6) and SMOKE_DELAY_SECONDS (default 5, doubled after each failed
# attempt up to 30) tune the retries. SMOKE_ALLOW_HTTP=1 accepts http://127.0.0.1 only, for
# scripts/test/test-smoke-stage-api.sh, which runs against a local server. Any other URL needs https.

set -euo pipefail

if [[ $# -ne 1 ]]; then
  printf 'Usage: %s <https-base-url>\n' "$0" >&2
  exit 2
fi

base_url="${1%/}"
attempts="${SMOKE_ATTEMPTS:-6}"
delay="${SMOKE_DELAY_SECONDS:-5}"

protocols='=https'
if [[ "${SMOKE_ALLOW_HTTP:-}" == 1 && "$base_url" == http://127.0.0.1:* ]]; then
  protocols='=http'
elif [[ "$base_url" != https://* ]]; then
  printf 'Smoke: the base URL must use https.\n' >&2
  exit 2
fi

workdir="$(mktemp -d)"
trap 'rm -rf "$workdir"' EXIT

# Prints the request id and succeeds when the response meets the contract. Otherwise prints the
# reason and fails.
check() {
  local status request_id
  : >"$workdir/headers"
  : >"$workdir/body"
  if ! status="$(curl --silent --proto "$protocols" --max-redirs 0 --connect-timeout 5 --max-time 10 \
    --dump-header "$workdir/headers" --output "$workdir/body" --write-out '%{http_code}' \
    "${base_url}/health" 2>/dev/null)"; then
    echo 'no response'
    return 1
  fi
  if [[ "$status" != 200 ]]; then
    echo "status ${status}"
    return 1
  fi
  # Exactly one JSON document, equal to the expected object.
  if ! jq -e -s '. == [{"status": "ok"}]' "$workdir/body" >/dev/null 2>&1; then
    echo 'unexpected body'
    return 1
  fi
  # The last value wins if the header repeats. Hono accepts and generates only these characters.
  request_id="$(tr -d '\r' <"$workdir/headers" | { grep -i '^x-request-id:' || true; } | tail -n 1 | sed 's/^[^:]*:[[:space:]]*//')"
  if [[ ! "$request_id" =~ ^[A-Za-z0-9_=-]{1,255}$ ]]; then
    echo 'missing or invalid X-Request-ID'
    return 1
  fi
  echo "$request_id"
}

for ((attempt = 1; attempt <= attempts; attempt++)); do
  if detail="$(check)"; then
    printf 'Smoke: pass on attempt %d/%d, GET /health returned 200, {"status":"ok"} and X-Request-ID %s.\n' \
      "$attempt" "$attempts" "$detail"
    exit 0
  fi
  printf 'Smoke: attempt %d/%d failed: %s.\n' "$attempt" "$attempts" "$detail" >&2
  if ((attempt < attempts)); then
    sleep "$delay"
    delay=$((delay * 2 > 30 ? 30 : delay * 2))
  fi
done

printf 'Smoke: failed after %d attempts. See docs/stage-api-deploy.md#automatic-deploy-runbook.\n' "$attempts" >&2
exit 1
