#!/usr/bin/env bash
# Offline test of scripts/mask-stage-api.sh with a fake `aws` command. It needs no credentials.

set -euo pipefail

cd "$(dirname "$0")/../.."

workdir="$(mktemp -d)"
trap 'rm -rf "$workdir"' EXIT

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

# The fake prints what `aws ... --output text` would print for the given FAKE_IDS.
cat > "$workdir/aws" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "${FAKE_IDS:-}"
FAKE
chmod +x "$workdir/aws"
export AWS_CLI="$workdir/aws"

run() {
  FAKE_IDS="$1" scripts/mask-stage-api.sh stage-certlab-api us-east-1
}

# 1. No API yet: succeeds and prints nothing.
out="$(run "")" || fail 'failed when no API exists'
[[ -z "$out" ]] || fail 'printed output when no API exists'

# 2. The CLI prints None for an empty result: nothing to mask.
out="$(run "None")" || fail 'failed on None'
[[ -z "$out" ]] || fail 'masked None'

# 3. One API: masks the id and the URL, and prints nothing else.
out="$(run "abc123def4")" || fail 'failed with one API'
expected=$'::add-mask::abc123def4\n::add-mask::https://abc123def4.execute-api.us-east-1.amazonaws.com'
[[ "$out" == "$expected" ]] || fail "unexpected output for one API: $out"

# 4. Two matches (tab or newline separated): masks both.
out="$(run $'abc123def4\tzzz999yyy8')" || fail 'failed with two APIs'
[[ "$(grep -c '^::add-mask::' <<<"$out")" -eq 4 ]] || fail 'did not mask both APIs'

# 5. A value that is not an id is never echoed.
out="$(run "not an id; rm")" || fail 'failed on a bad value'
[[ -z "$out" ]] || fail 'echoed a value that is not an id'

# 6. Wrong usage fails.
if scripts/mask-stage-api.sh >/dev/null 2>&1; then fail 'accepted missing arguments'; fi

printf 'Mask script tests passed.\n'
