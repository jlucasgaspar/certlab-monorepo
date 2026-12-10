#!/usr/bin/env bash
# Masks the stage HTTP API id and its execute-api URL in the GitHub Actions log.
#
#   scripts/mask-stage-api.sh <api-name> <region>
#
# Terraform prints the API id in lines such as "[id=...]", and the default URL is derived from it.
# The workflow runs this before `terraform init`, so every later line that contains the id is
# masked. It looks the API up by name with a read-only call (apigateway:GET on /apis). It prints
# only `::add-mask::` commands (which the runner consumes), never the id or the raw response, and it
# succeeds silently when the API does not exist yet. When GITHUB_ENV is set it also exports the id
# as STAGE_API_IDS for the redaction filter (the file only, never the log). Set AWS_CLI to replace the `aws` command in tests.

set -euo pipefail

if [[ $# -ne 2 ]]; then
  printf 'Usage: %s <api-name> <region>\n' "$0" >&2
  exit 2
fi

api_name="$1"
region="$2"
aws_cli="${AWS_CLI:-aws}"

# Never trace this script: it handles the id.
set +x

ids="$("$aws_cli" apigatewayv2 get-apis --region "$region" \
  --query "Items[?Name=='${api_name}'].ApiId" --output text)"

for id in $ids; do
  # `text` output prints "None" for an empty result in some CLI versions. Accept only real ids.
  if [[ "$id" =~ ^[a-z0-9]{8,12}$ ]]; then
    echo "::add-mask::${id}"
    echo "::add-mask::https://${id}.execute-api.${region}.amazonaws.com"
    known_ids="${known_ids:+${known_ids} }${id}"
  fi
done

# Hand the id to the redaction filter of the next steps (scripts/redact-terraform-output.sh reads
# STAGE_API_IDS), so it is redacted from the first line, before Terraform prints it. The value goes
# to the file only, never to the log, and the runner already masks it.
if [[ -n "${known_ids:-}" && -n "${GITHUB_ENV:-}" ]]; then
  echo "STAGE_API_IDS=${known_ids}" >> "$GITHUB_ENV"
fi
