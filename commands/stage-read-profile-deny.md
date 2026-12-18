# Prove the read profile deny

Prove that `certlab-stage-read` cannot decrypt a `SecureString`, before and after the database credentials are stored. **Step 1** is the inline policy in [No secret values for the read profile](../docs/stage-bootstrap.md#no-secret-values-for-the-read-profile): it must be on the permission set first.

**Who runs it:** the maintainer, with the [Neon runbook](../docs/neon-stage-runbook.md#maintainer-procedure). **Result:** the deny proven on `not-a-secret` values, then the final setup checked with no decrypting read.

## Step 2: prove the deny

Prove the deny on the final parameter names, with a non-secret value, before any credential is stored. **Never run a decrypting read on a parameter that holds a credential**: `--query` filters only the output, not what reaches the process.
1. As `admin` with `certlab-stage-read-write` on `certlab-stage`, create `/certlab/stage/database/runtime-url` and `/certlab/stage/database/migration-url` in **Systems Manager → Parameter Store**, as step 3 of the [Neon runbook](../docs/neon-stage-runbook.md#maintainer-procedure) describes (tier Standard, `SecureString`, KMS key `alias/aws/ssm`, the [standard tags](../docs/stage-bootstrap.md#naming-and-tags) with `managed-by = manual`), each with the value `not-a-secret`.
2. After a new sign-in (`aws sso login --profile certlab-stage-read`), run this block (bash, zsh or fish). It checks by metadata that `/certlab/stage/database` holds exactly the two new parameters at version 1, then passes only when each read fails with an explicit deny on `kms:Decrypt`. It prints no value and no error text:

   ```sh
   sh -c '
   tree="$(aws ssm describe-parameters --profile certlab-stage-read --region us-east-1 \
       --parameter-filters "Key=Path,Option=Recursive,Values=/certlab/stage/database" \
       --query "sort_by(Parameters, &Name)[].[Name,Version]" --output text 2>/dev/null)" ||
     { echo "FAIL: metadata not read"; exit 1; }
   expected="$(printf "/certlab/stage/database/migration-url\t1\n/certlab/stage/database/runtime-url\t1")"
   [ "$tree" = "$expected" ] ||
     { echo "FAIL: /certlab/stage/database must hold only the two new parameters, at version 1"; exit 1; }
   echo "metadata: only the two new parameters"
   for call in "get-parameter --name /certlab/stage/database/runtime-url" \
       "get-parameter --name /certlab/stage/database/migration-url" \
       "get-parameter-history --name /certlab/stage/database/runtime-url" \
       "get-parameter-history --name /certlab/stage/database/migration-url" \
       "get-parameters-by-path --path /certlab/stage/database --recursive"; do
     if out="$(aws ssm $call --with-decryption --profile certlab-stage-read --region us-east-1 \
         --query "length(@)" --output text 2>&1)"; then
       echo "FAIL: ${call%% *} succeeded"; exit 1
     fi
     printf %s "$out" | grep -q AccessDeniedException &&
       printf %s "$out" | grep -q "kms:Decrypt" &&
       printf %s "$out" | grep -q "explicit deny" ||
       { echo "FAIL: ${call%% *} did not fail with an explicit deny on kms:Decrypt"; exit 1; }
     echo "denied: ${call%% *}"
   done'
   ```

   **Expected:** the `metadata:` line and five `denied:` lines. Only then store the credentials (step 3 of the Neon runbook).

## Step 3: check the final setup

After the credentials are stored, check the final setup with no decrypting read. Run from the repository root, in bash. It checks that both parameters are `SecureString` with `aws/ssm`, that the provisioned policy matches step 1, and that the IAM policy simulator gives `explicitDeny` for each URL:

```sh
(
  set -euo pipefail
  unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_PROFILE
  export AWS_REGION=us-east-1
  tmp="$(mktemp -d)"
  trap 'rm -r "$tmp"' EXIT
  read_aws() { aws --profile certlab-stage-read "$@" 2>/dev/null; }
  for name in runtime-url migration-url; do
    meta="$(read_aws ssm describe-parameters \
      --parameter-filters "Key=Name,Values=/certlab/stage/database/$name" \
      --query 'Parameters[0].[Type,KeyId]' --output text)" || { echo "FAIL: metadata of $name"; exit 1; }
    [[ "$meta" == $'SecureString\talias/aws/ssm' ]] || { echo "FAIL: metadata of $name"; exit 1; }
    echo "metadata: $name"
  done
  role="$(read_aws iam list-roles --path-prefix /aws-reserved/sso.amazonaws.com/ \
    --query 'Roles[?starts_with(RoleName, `AWSReservedSSO_certlab-stage-read_`)].RoleName' --output text)"
  [[ "$role" =~ ^AWSReservedSSO_certlab-stage-read_[0-9a-f]+$ ]] || { echo 'FAIL: expected one role of certlab-stage-read'; exit 1; }
  awk '/^### No secret values for the read profile/{f=1} f && /```json/{g=1; next} g && /```/{exit} g' \
    docs/stage-bootstrap.md >"$tmp/expected.json"
  read_aws iam get-role-policy --role-name "$role" --policy-name AwsSSOInlinePolicy \
    --query PolicyDocument --output json >"$tmp/actual.json" || { echo 'FAIL: provisioned policy not read'; exit 1; }
  scripts/compare-iam-policy.sh "$tmp/expected.json" "$tmp/actual.json" >/dev/null 2>&1 ||
    { echo 'FAIL: the provisioned policy differs from step 1'; exit 1; }
  echo 'policy: the provisioned deny matches step 1'
  role_arn="$(read_aws iam get-role --role-name "$role" --query Role.Arn --output text)"
  account="$(read_aws sts get-caller-identity --query Account --output text)"
  for name in runtime-url migration-url; do
    decision="$(read_aws iam simulate-principal-policy --policy-source-arn "$role_arn" \
      --action-names kms:Decrypt --resource-arns '*' \
      --context-entries "ContextKeyName=kms:EncryptionContext:PARAMETER_ARN,ContextKeyType=string,ContextKeyValues=arn:aws:ssm:us-east-1:$account:parameter/certlab/stage/database/$name" \
      --query 'EvaluationResults[0].EvalDecision' --output text)" || { echo "FAIL: simulation of $name"; exit 1; }
    [[ "$decision" == explicitDeny ]] || { echo "FAIL: kms:Decrypt on $name is $decision"; exit 1; }
    echo "simulated explicitDeny: $name"
  done
)
```

**Expected:** two `metadata:` lines, the `policy:` line and two `simulated explicitDeny:` lines. On a `FAIL` of the policy or the simulation, stop, fix the permission set, and run step 2 again on new `not-a-secret` parameters before storing any credential.
