# Replace the stage certificate

Replace the ACM certificate of `api.stage.certlab.app` without breaking the deletion guard. The MVP is not expected to need this.

**Who runs it:** the maintainer for every console step, as `admin` with `certlab-stage-read-write`, in `us-east-1`. Agents run only the read-only checks. **Result:** pieces 2 to 4 of the [domain table](../docs/stage-api-deploy.md#domain-pieces) pass, and the next plan shows no change.

**Stop at any check that fails** and do not continue to the next step.

## Rules

- ACM rejects deleting a certificate that the custom domain uses, and the [deletion guard](../docs/stage-api-deploy.md#deletion-guard) blocks a plan that replaces `aws_acm_certificate.api`.
- Never add a `removed` block for the certificate or its waiter: both stay declared in `infra/envs/stage/domain.tf`.
- With the pinned AWS provider (6.74; recheck after an upgrade), once the original certificate is deleted, the next plan creates the certificate and its waiter again with `0 to destroy`, and the guard lets it through.

## Steps

1. **Hold the runs:** [Hold the runs](stage-recover-resource.md#hold-the-runs).
2. **Note the original ID:** run [Check the custom domain](stage-check.md#check-the-custom-domain) and note `certificateId`.
3. **Free the original certificate**, with one of the two sequences:
   - **Swap first (preferred, stage keeps answering).** `export ATTEMPT_STARTED="$(date -u +%s)"`, then **ACM → Request** a public certificate for `api.stage.certlab.app` with DNS validation (temporary, outside Terraform). Run the [validation record check](#validation-record-check) until it passes, adding its record in Cloudflare if it differs and keeping the existing one. Note its ID. In **API Gateway → Custom domain names → `api.stage.certlab.app` → Configurations → Edit**, choose that temporary certificate and save; the custom domain check must now show its ID.
   - **Domain recreated (stage stops answering until step 6).** Delete the API mapping, then the custom domain `api.stage.certlab.app`.
4. **Delete the original certificate:** run the [pre-delete check](#check-a-certificate-before-deleting-it) with the original ID until it passes (ACM can take minutes to drop the association), then delete exactly that ID.
5. **Plan and apply:** steps 4 and 5 of [Delete and recreate a resource](stage-recover-resource.md#delete-and-recreate-a-resource). The reviewed plan creates the certificate and the waiter (and, after a recreated domain, the domain and the mapping), with `0 to destroy`. Only when the plan creates `aws_acm_certificate.api`, run `export ATTEMPT_STARTED="$(date -u +%s)"` right before the dispatch with apply. Run the validation record check while it waits for `ISSUED`; fix the Cloudflare record if it changed. **Stop** if the guard blocks the plan: if the log says `aws_acm_certificate.api is tainted, so must be replaced`, the certificate of this attempt failed; check and delete exactly its ID, then plan again. Otherwise the original still exists; finish step 4.
6. **Finish:**
   - Swap first: the custom domain check must show the Terraform certificate. Run the pre-delete check on the temporary ID until it passes, delete it, and remove from Cloudflare any validation record no certificate uses.
   - Domain recreated: the first smoke test fails, as expected, while the piece 4 CNAME points to the deleted domain; confirm that `Terraform apply` succeeded. Update the CNAME to the new target, wait until `dig CNAME api.stage.certlab.app +short @1.1.1.1` and `@8.8.8.8` return it, then dispatch without and with apply again: the plan shows no change and the smoke test passes.
7. **Check:** pieces 2 to 4 of the [domain table](../docs/stage-api-deploy.md#domain-pieces) pass, and the next plan shows no change.

## If an apply times out waiting for ISSUED

The certificate of this attempt exists but the waiter is not in the state. Do not create another certificate and do not reset `ATTEMPT_STARTED`:

1. Keep the same `ATTEMPT_STARTED` and note the certificate ID that the validation record check reports for this attempt.
2. Fix the record in Cloudflare and rerun the check until it passes (`ISSUED`).
3. Dispatch without apply. The new plan, with `0 to destroy`, creates only the waiter and updates the domain in place (swap first), or creates the waiter, the domain and the mapping (domain recreated). **Stop** if it creates a certificate.
4. Dispatch with apply and the new digest, then continue at step 6.

## Validation record check

Use it while a certificate is being created or replaced. It reports only the certificate created since the attempt started.

1. Right before the action that creates the certificate (the console request, or the dispatch whose apply creates it), run `export ATTEMPT_STARTED="$(date -u +%s)"` in the shell where you will run the block.
2. Run the block from the repository root, in bash, with the read-only profile.
3. **Pass:** exactly one certificate created since `ATTEMPT_STARTED`, `ISSUED`, and its record resolves to the ACM value. **Stop:** `FAILED` or `VALIDATION_TIMED_OUT` never become `ISSUED`; start a new attempt. Otherwise run it again in a minute.

The printed `name` and `value` are the piece 2 record (public once in DNS). The ARN stays in a variable and AWS errors are masked; keep the certificate IDs in your terminal.

```sh
(
  set -euo pipefail
  unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_PROFILE
  [[ "${ATTEMPT_STARTED:-}" =~ ^[0-9]+$ ]] ||
    { echo 'Run export ATTEMPT_STARTED="$(date -u +%s)" right before the attempt starts.' >&2; exit 1; }
  tmp="$(mktemp -d)"
  trap 'rm -r "$tmp"' EXIT
  aws_read() {
    aws --profile certlab-stage-read --region us-east-1 --output json "$@" 2>"$tmp/error" ||
      { scripts/compare-iam-policy.sh --mask <"$tmp/error" >&2; return 1; }
  }
  # Every status and key type, so no certificate for the name is left out of the list.
  certificates="$(aws_read acm list-certificates \
    --certificate-statuses PENDING_VALIDATION ISSUED INACTIVE EXPIRED VALIDATION_TIMED_OUT REVOKED FAILED \
    --includes keyTypes=RSA_2048,RSA_3072,RSA_4096,EC_prime256v1,EC_secp384r1,EC_secp521r1 |
    jq --argjson since "$ATTEMPT_STARTED" '
      # CreatedAt is ISO 8601 with an offset, or epoch seconds with cli_timestamp_format = wire.
      # Anything else stops the block instead of hiding the certificate.
      def epoch: if type == "number" then floor else
        [capture("^(?<t>[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})([.][0-9]+)?(?<z>Z|[+-][0-9]{2}:?[0-9]{2})$")]
        | if length == 1 then .[0] else error("unreadable CreatedAt") end
        | (.t + "Z" | fromdateiso8601) - (if .z == "Z" then 0 else
            (if .z[0:1] == "-" then -1 else 1 end) * ((.z[1:3] | tonumber) * 3600 + (.z[-2:] | tonumber) * 60) end)
        end;
      [.CertificateSummaryList[] | select(.DomainName == "api.stage.certlab.app")
        | {arn: .CertificateArn, id: (.CertificateArn | split("/") | last), created: .CreatedAt,
           at: (.CreatedAt | epoch), status: .Status, inUse: .InUse}
        | .attempt = (.at >= $since)]
      | sort_by(.at)')"
  jq -r '.[] | [.id, (.created | tostring), .status, (if .inUse == true then "in use" elif .inUse == false then "not in use" else "unknown" end),
    (if .attempt then "this attempt" else "earlier" end)] | @tsv' <<<"$certificates"
  count="$(jq '[.[] | select(.attempt)] | length' <<<"$certificates")"
  [[ "$count" -gt 0 ]] || { echo 'No certificate created since the attempt started yet; run again in a minute.' >&2; exit 1; }
  [[ "$count" -eq 1 ]] ||
    { echo "$count certificates were created since the attempt started; tell them apart by ID in the console first." >&2; exit 1; }
  cert_arn="$(jq -r '.[] | select(.attempt) | .arn' <<<"$certificates")"
  certificate="$(aws_read acm describe-certificate --certificate-arn "$cert_arn" | jq -c '.Certificate | {
    status: .Status, renewal: .RenewalEligibility,
    inUse: (.InUseBy | if type == "array" then length > 0 else null end),
    name: .DomainValidationOptions[0].ResourceRecord.Name,
    value: .DomainValidationOptions[0].ResourceRecord.Value}')"
  [[ -n "$certificate" ]] || { echo 'Could not read the certificate of this attempt.' >&2; exit 1; }
  jq . <<<"$certificate"
  IFS=$'\t' read -r status name value < <(jq -r '[.status, .name // "", .value // ""] | @tsv' <<<"$certificate")
  case "$status" in
    ISSUED | PENDING_VALIDATION) ;;
    *) echo "The certificate of this attempt is $status and will not become ISSUED; start a new attempt." >&2; exit 1 ;;
  esac
  [[ -n "$name" ]] || { echo 'ACM has not published the validation record yet; run again in a minute.' >&2; exit 1; }
  if [[ "$(dig CNAME "$name" +short)" != "$value" ]]; then
    echo "The certificate of this attempt is $status, and its validation record does not resolve to the ACM value yet." >&2
    exit 1
  fi
  if [[ "$status" != ISSUED ]]; then
    echo 'The validation record resolves; the certificate of this attempt is still PENDING_VALIDATION. Run again in a minute.' >&2
    exit 1
  fi
  echo 'The certificate of this attempt is ISSUED, and its validation record resolves to the ACM value.'
)
```

## Check a certificate before deleting it

Run it with the exact certificate ID in `CERT_ID`, from the repository root, in bash. It passes only when the certificate is for `api.stage.certlab.app` and ACM returns an explicit, empty association list. Delete only an ID that this check has just passed, and match that ID in **ACM → List certificates** before you choose **Delete**.

```sh
(
  set -euo pipefail
  unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_PROFILE
  [[ "${CERT_ID:-}" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] ||
    { echo 'Set CERT_ID to the full certificate ID you noted.' >&2; exit 1; }
  tmp="$(mktemp -d)"
  trap 'rm -r "$tmp"' EXIT
  aws_read() {
    aws --profile certlab-stage-read --region us-east-1 --output json "$@" 2>"$tmp/error" ||
      { scripts/compare-iam-policy.sh --mask <"$tmp/error" >&2; return 1; }
  }
  account="$(aws_read sts get-caller-identity | jq -r '.Account')"
  certificate="$(aws_read acm describe-certificate --certificate-arn "arn:aws:acm:us-east-1:${account}:certificate/${CERT_ID}" |
    jq -c --arg id "$CERT_ID" '.Certificate | {id: $id, domain: .DomainName, status: .Status,
      uses: (.InUseBy | if type == "array" then length else null end)}
      | .verdict = (if .domain != "api.stage.certlab.app" then "other-domain"
          elif .uses == null then "unknown" elif .uses == 0 then "free" else "in-use" end)')"
  jq . <<<"$certificate"
  case "$(jq -r '.verdict // empty' <<<"$certificate")" in
    free) echo "ACM reports no association for $CERT_ID. Delete exactly this ID." ;;
    other-domain) echo "Certificate $CERT_ID is not for api.stage.certlab.app; do not delete it." >&2; exit 1 ;;
    unknown) echo "ACM did not return the associations of $CERT_ID; do not delete it." >&2; exit 1 ;;
    in-use) echo "Certificate $CERT_ID is still in use; do not delete it." >&2; exit 1 ;;
    *) echo "Could not read certificate $CERT_ID; do not delete it." >&2; exit 1 ;;
  esac
)
```
