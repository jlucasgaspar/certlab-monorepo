#!/usr/bin/env bash
# Redacts the stage HTTP API id from Terraform output, line by line, from stdin to stdout.
#
#   terraform apply ... 2>&1 | scripts/redact-terraform-output.sh
#
# The API id is the secret: the default URL derives from it. Terraform prints it in "[id=...]" lines
# of aws_apigatewayv2_api, in diffs (api_id, source_arn) and in error messages that quote an API
# Gateway URL. This filter is narrow on purpose, and it changes nothing else. Matching is case
# insensitive, and a replacement is the text *** :
#
#   1. Known ids. The id is known from the start when the API already exists: set STAGE_API_IDS
#      (space separated, validated here) and it is replaced everywhere, even before Terraform prints
#      it. scripts/mask-stage-api.sh writes it to GITHUB_ENV for this, without printing it.
#   2. Learned ids. It learns the id from "aws_apigatewayv2_api.<name>: ... [id=<id>]" and
#      "[id=<id>, 10s elapsed]" lines, and from provider errors such as
#      "reading API Gateway v2 API (<id>): ...", then replaces it everywhere, starting on that line.
#   3. Shapes, even before an id is known: <id>.execute-api[-fips].<region>.amazonaws.com host
#      names, execute-api ARNs (arn:aws:execute-api:<region>:<account>:<id>/...), API Gateway paths
#      (/apis/<id>, also URL encoded as %2Fapis%2F<id>), `api_id = "..."` values and the `"ApiId" =
#      "..."` dimension of the 5xx alarm, including both values of a replacement diff, so an old id
#      that no lookup knows any more is redacted too.
#
# Documented limits: an id printed on its own before anything identifies it, and a URL-encoded form
# that this flow does not produce, cannot be recognized. scripts/check-terraform-log-redaction.sh
# checks the result afterwards.
#
# The filter prints nothing of its own. It exits non-zero if awk fails, and callers run it with
# `set -o pipefail`, so a failing filter fails the step instead of printing unfiltered output. All
# matching is linear: it uses index() and a bounded walk, never an open-ended regex on a long line.

set -euo pipefail

exec awk '
function is_alnum(c) {
  return c ~ /^[A-Za-z0-9]$/
}

# Length of the run of letters and digits that starts at position pos of s.
function run_len(s, pos,    n) {
  n = 0
  while (pos + n <= length(s) && is_alnum(substr(s, pos + n, 1))) {
    n++
  }
  return n
}

function learn(id) {
  id = tolower(id)
  if (length(id) >= 8 && length(id) <= 12 && id ~ /^[a-z0-9]+$/) {
    learned[id] = 1
  }
}

# Replaces every case-insensitive occurrence of the literal id.
function redact_id(line, id,    out, p, lo) {
  out = ""
  while ((p = index(tolower(line), id)) > 0) {
    out = out substr(line, 1, p - 1) "***"
    line = substr(line, p + length(id))
  }
  return out line
}

# <id>.execute-api[-fips].<region>.amazonaws.com
function redact_hosts(line,    out, p, q) {
  out = ""
  while ((p = index(tolower(line), ".execute-api")) > 0) {
    q = p - 1
    while (q >= 1 && is_alnum(substr(line, q, 1))) {
      q--
    }
    if (q < p - 1) {
      out = out substr(line, 1, q) "***"
    } else {
      out = out substr(line, 1, q)
    }
    out = out substr(line, p, 12)
    line = substr(line, p + 12)
  }
  return out line
}

# execute-api:<region>:<account>:<id>
function redact_arns(line,    out, p, rest, c1, c2, c3, n) {
  out = ""
  while ((p = index(tolower(line), "execute-api:")) > 0) {
    out = out substr(line, 1, p + 11)
    line = substr(line, p + 12)
    c1 = index(line, ":")
    # Not an ARN (for example the IAM action execute-api:Invoke): leave the text as it is.
    if (c1 == 0 || c1 > 20 || substr(line, 1, c1 - 1) !~ /^[A-Za-z0-9*-]*$/) { continue }
    rest = substr(line, c1 + 1)
    c2 = index(rest, ":")
    if (c2 == 0 || c2 > 14 || substr(rest, 1, c2 - 1) !~ /^[0-9*]*$/) { continue }
    n = run_len(rest, c2 + 1)
    out = out substr(line, 1, c1) substr(rest, 1, c2)
    if (n > 0) {
      out = out "***"
    }
    line = substr(rest, c2 + 1 + n)
  }
  return out line
}

# /apis/<id> and %2Fapis%2F<id>
function redact_paths(line, marker,    out, p, n) {
  out = ""
  while ((p = index(tolower(line), marker)) > 0) {
    out = out substr(line, 1, p - 1 + length(marker))
    line = substr(line, p + length(marker))
    n = run_len(line, 1)
    if (n > 0) {
      out = out "***"
      line = substr(line, n + 1)
    }
  }
  return out line
}

# api_id = "old" -> "new", and the alarm dimension "ApiId" = "old" -> "new". The key keeps its case.
function redact_api_id(line,    out, lo, key) {
  out = ""
  lo = tolower(line)
  while (match(lo, /(api_id|"apiid")[ ]*=[ ]*"[^"]*"( -> "[^"]*")?/)) {
    key = substr(line, RSTART, index(substr(lo, RSTART), "=") - 1)
    sub(/[ ]+$/, "", key)
    if (substr(lo, RSTART, RLENGTH) ~ / -> "/) {
      out = out substr(line, 1, RSTART - 1) key " = \"***\" -> \"***\""
    } else {
      out = out substr(line, 1, RSTART - 1) key " = \"***\""
    }
    line = substr(line, RSTART + RLENGTH)
    lo = tolower(line)
  }
  return out line
}

BEGIN {
  n = split(ENVIRON["STAGE_API_IDS"], seeds, /[ \t,]+/)
  for (i = 1; i <= n; i++) {
    learn(seeds[i])
  }
}

{
  line = $0
  lo = tolower(line)

  # Learn from the resource line of the API: "[id=<id>]" and "[id=<id>, 10s elapsed]".
  if (match(lo, /aws_apigatewayv2_api\.[a-z0-9_-]+: /)) {
    rest = substr(lo, RSTART + RLENGTH)
    p = index(rest, "[id=")
    if (p > 0) {
      rest = substr(rest, p + 4)
      learn(substr(rest, 1, run_len(rest, 1)))
    }
  }

  # Learn from provider errors that quote the id before any "[id=...]" line was printed, for example
  # when CreateApi succeeds and the read right after fails: "API Gateway v2 API (<id>)", "Stage
  # (<id>/$default)".
  p = index(lo, "api gateway")
  if (p > 0) {
    rest = substr(lo, p)
    q = index(rest, "(")
    if (q > 0) {
      rest = substr(rest, q + 1)
      n = run_len(rest, 1)
      c = substr(rest, n + 1, 1)
      if ((c == ")" || c == "/") && n > 0) {
        learn(substr(rest, 1, n))
      }
    }
  }

  for (id in learned) {
    line = redact_id(line, id)
  }
  line = redact_hosts(line)
  line = redact_arns(line)
  line = redact_paths(line, "/apis/")
  line = redact_paths(line, "%2fapis%2f")
  line = redact_api_id(line)

  print line
  fflush()
}
'
