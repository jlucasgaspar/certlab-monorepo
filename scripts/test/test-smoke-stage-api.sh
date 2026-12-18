#!/usr/bin/env bash
# Offline test of scripts/smoke-stage-api.sh against a local HTTP server on 127.0.0.1. It needs
# python3, curl and jq, but no credentials and no network, and it never calls stage. Each path
# prefix of the server plays one answer of the API, so the failure cases never disturb stage.

set -euo pipefail

cd "$(dirname "$0")/../.."
smoke="$PWD/scripts/smoke-stage-api.sh"

workdir="$(mktemp -d)"
server_pid=''
cleanup() {
  if [[ -n "$server_pid" ]]; then
    kill "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
  fi
  rm -rf "$workdir"
}
trap cleanup EXIT

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

cat >"$workdir/server.py" <<'EOF'
import http.server
import sys

flaky_calls = 0

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def answer(self, status, body, headers):
        data = body.encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        for name, value in headers:
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        global flaky_calls
        case = self.path.split("/")[1]
        if self.path != f"/{case}/health":
            case = None
        elif case == "flaky":
            flaky_calls += 1
            case = "down" if flaky_calls < 3 else "ok"
        self.answer(*RESPONSES.get(case, NOT_FOUND))

OK = '{"status":"ok"}'
RID = [("X-Request-Id", "5f0c6b1e-2a8d-4c1b-9f3e-7d2a1c4b8e90")]
NOT_FOUND = (404, '{"message":"Not Found"}', [])
RESPONSES = {
    "ok": (200, OK, RID),
    "spaced": (200, '{ "status": "ok" }\n', [("x-request-id", "abc_DEF-123=")]),
    "down": (503, '{"message":"Service Unavailable"}', []),
    "bad-body": (200, '{"status":"degraded"}', RID),
    "extra-field": (200, '{"status":"ok","debug":true}', RID),
    "not-json": (200, "ok", RID),
    "two-docs": (200, '{"status":"degraded"}\n{"status":"ok"}', RID),
    "ok-twice": (200, '{"status":"ok"}{"status":"ok"}', RID),
    "no-header": (200, OK, []),
    "bad-header": (200, OK, [("X-Request-Id", "bad id; with spaces")]),
    "redirect": (302, "", [("Location", "/ok/health")]),
}

server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
with open(sys.argv[1], "w") as port_file:
    port_file.write(str(server.server_address[1]))
server.serve_forever()
EOF

python3 -I "$workdir/server.py" "$workdir/port" &
server_pid=$!
for _ in $(seq 50); do
  [[ -s "$workdir/port" ]] && break
  sleep 0.1
done
[[ -s "$workdir/port" ]] || fail 'the local server did not start'
base="http://127.0.0.1:$(cat "$workdir/port")"

export SMOKE_ALLOW_HTTP=1 SMOKE_DELAY_SECONDS=0

passes() { # <case> [attempts]
  SMOKE_ATTEMPTS="${2:-1}" "$smoke" "$base/$1" >"$workdir/out" 2>"$workdir/err" ||
    fail "$1: failed: $(cat "$workdir/err")"
}

fails() { # <case> <expected reason>
  if SMOKE_ATTEMPTS=2 "$smoke" "$base/$1" >"$workdir/out" 2>"$workdir/err"; then fail "$1: passed"; fi
  grep -qF "attempt 2/2 failed: $2." "$workdir/err" || fail "$1: missing reason '$2' in: $(cat "$workdir/err")"
  grep -qF 'failed after 2 attempts' "$workdir/err" || fail "$1: no final failure line"
}

# 1. The contract: 200, {"status":"ok"} and X-Request-ID. The request id is printed.
passes ok
grep -qF 'X-Request-ID 5f0c6b1e-2a8d-4c1b-9f3e-7d2a1c4b8e90' "$workdir/out" || fail 'ok: request id not printed'

# 2. Whitespace in the JSON and a lower-case header name are the same contract. A trailing slash
#    on the base URL is dropped, as in the invoke_url of the $default stage.
passes spaced
passes ok/

# 3. A temporary failure is retried until the API answers.
passes flaky 3
grep -qF 'pass on attempt 3/3' "$workdir/out" || fail 'flaky: did not pass on the third attempt'
grep -qF 'attempt 1/3 failed: status 503.' "$workdir/err" || fail 'flaky: first failure not reported'

# 4. Each divergence from the contract fails after the attempts.
fails down 'status 503'
fails nope 'status 404'
fails bad-body 'unexpected body'
fails extra-field 'unexpected body'
fails not-json 'unexpected body'
fails two-docs 'unexpected body'
fails ok-twice 'unexpected body'
fails no-header 'missing or invalid X-Request-ID'
fails bad-header 'missing or invalid X-Request-ID'
fails redirect 'status 302'

# 5. No answer at all (a closed port) fails too.
closed_port="$(python3 -I -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')"
if SMOKE_ATTEMPTS=2 "$smoke" "http://127.0.0.1:${closed_port}" >/dev/null 2>"$workdir/err"; then fail 'closed port: passed'; fi
grep -qF 'failed: no response.' "$workdir/err" || fail "closed port: $(cat "$workdir/err")"

# 6. The URL and the body never reach the output.
for case in ok down bad-body; do
  SMOKE_ATTEMPTS=1 "$smoke" "$base/$case" >"$workdir/out" 2>&1 || true
  if grep -qF -e '127.0.0.1' -e 'degraded' -e 'Service Unavailable' "$workdir/out"; then fail "$case: printed the URL or the body"; fi
done

# 7. Without the test switch, only https is accepted. With it, http is accepted only on 127.0.0.1.
if SMOKE_ALLOW_HTTP='' "$smoke" "$base/ok" >/dev/null 2>"$workdir/err"; then fail 'accepted http without the test switch'; fi
grep -qF 'must use https' "$workdir/err" || fail 'no https message'
if "$smoke" "http://localhost:$(cat "$workdir/port")/ok" >/dev/null 2>"$workdir/err"; then fail 'accepted http on another host'; fi
grep -qF 'must use https' "$workdir/err" || fail 'no https message for another host'
if "$smoke" >/dev/null 2>&1; then fail 'accepted missing arguments'; fi

printf 'Smoke script tests passed.\n'
