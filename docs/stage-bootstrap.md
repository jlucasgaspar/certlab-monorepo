# Stage bootstrap conventions

The decisions in force for the stage environment. Setup issues apply them and choose no alternative. A change needs new evidence and a maintainer decision, recorded here. Background: [ADR-0006](adr/0006-infrastructure-aws-terraform.md) and [design.md](design.md) section 6.

The repository is public. No account ID, alias, e-mail, project ID, ARN, credential or connection string goes here ([Private identifiers](#private-identifiers)).

## AWS accounts

- A Certlab-controlled AWS Organization holds the accounts.
- **Management account** `certlab-admin`: only Organizations, billing, Budgets and IAM Identity Center. No workload.
- OU `Workloads` holds the member account `certlab-stage`.
- `certlab-prod` comes in phase 3. Security Tooling, Log Archive, Control Tower and a landing zone are out of scope.
- The maintainer's personal AWS account stays outside the Organization.

## Human access and root

- Humans sign in through IAM Identity Center with temporary sessions and MFA. No long-lived access keys for people or workloads.
- Permission sets go to groups, never to users. Group `Admins` holds `admin`, backed by the Certlab project e-mail: the only human identity in the Organization. It has `certlab-admin-read-write` on `certlab-admin`, and `certlab-stage-read-write` and `certlab-stage-read` on `certlab-stage`. Other groups are created when a person needs them.
- The maintainer uses a dedicated Certlab browser profile for the access portal. It only separates sessions; authorization comes from the assignments.
- Terraform creates resources through CI ([Terraform state and CI identity](#terraform-state-and-ci-identity)). Anything created by hand is imported into Terraform or removed. Production is read-only for humans.
- Three permission sets, each named after its account:
  - `certlab-admin-read-write`: governance of the management account (`AdministratorAccess`), console only.
  - `certlab-stage-read-write`: administrative and console work in stage and the exceptional bootstrap (`AdministratorAccess`). Allows IAM changes: use it only when the console needs it.
  - `certlab-stage-read`: everyday inspection (`ReadOnlyAccess`) plus the inline policy of [No secret values for the read profile](#no-secret-values-for-the-read-profile). The only level used from the terminal.
- **The only AWS CLI profile is `certlab-stage-read`** (`admin`, `certlab-stage-read`, `certlab-stage`). Future accounts get `certlab-<account>-read`. No permanent profile for a `read-write` set, the management account or root. Agents use only `certlab-stage-read` ([maintainer-local-setup.md](maintainer-local-setup.md#aws-cli-profile)).
- **Temporary administrator profile (exception).** Only for the one-time bootstrap and the recovery of the stage state backend ([infra/README.md](../infra/README.md)). Unnamed in the repository, created with `aws configure sso`, removed at the end (`aws sso logout`, delete the profile, unset `AWS_PROFILE`). Agents never use it. Every other administrative task runs in the console.
- If the administrator cannot open Billing and Budgets in a temporary session, enable billing access for IAM and Identity Center roles in the management account settings.
- The management account root has MFA, no access keys, and the project e-mail. It is only for recovery and root-only tasks.
- Member accounts use centralized root access, with no persistent root credentials.
- **Terraform runs in CI through GitHub OIDC.** The exception: the administrator creates the OIDC provider and the CI role in the console with `certlab-stage-read-write`, and Terraform adopts them with `import` blocks applied by CI ([github-oidc-runbook.md](github-oidc-runbook.md)).
- `certlab-prod` access is decided in phase 3 with the same model.

## Manual governance

The Organization, Identity Center, the OU, the member account, assignments, centralized root access and the budget are created by the maintainer in the console, outside Terraform. Agents verify read-only and never create, change or delete external resources. Workloads in `certlab-stage` are managed by Terraform.

- **Identity Center:** single-Region instance in `us-east-1` (cannot change later). MFA at every sign-in, with an authenticator app or a security key.
- **Permission sets:** only the AWS managed policies above, no customer-managed policy, and no inline policy other than the deny on `certlab-stage-read`. Sessions: 1 hour for both `read-write` sets, up to 8 hours for `certlab-stage-read`.
- **Root:** two MFA devices on the management account root, a tested MFA sign-in, no access keys.
- **Budget recipients:** confirmed and active. The budget has no account filter ([Budget](#budget)).
- **Accounts:** only `certlab-admin` and `certlab-stage` until a decision adds `certlab-prod`.

Checks, recovery and exceptional root use: [aws-organization-runbook.md](aws-organization-runbook.md).

### No secret values for the read profile

`ReadOnlyAccess` includes `ssm:Get*`, and a `SecureString` with the AWS managed key `aws/ssm` decrypts without a key policy change. Without a deny, `certlab-stage-read` could read the database URLs. Parameter Store decrypts with `kms:Decrypt` and the encryption context `PARAMETER_ARN`, so this inline policy blocks decryption of every parameter and keeps the metadata readable.

1. Before the first `SecureString` value is stored, as `admin` with `certlab-admin-read-write` in the management account: **IAM Identity Center → Permission sets → `certlab-stage-read` → Inline policy → Edit**, paste this document, save, and update the provisioned account `certlab-stage` if the console asks:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Sid": "DenySecureStringDecryption",
         "Effect": "Deny",
         "Action": "kms:Decrypt",
         "Resource": "*",
         "Condition": {
           "StringLike": { "kms:EncryptionContext:PARAMETER_ARN": "arn:aws:ssm:*:*:parameter/*" }
         }
       }
     ]
   }
   ```

2. Prove the deny on the final parameter names, with a non-secret value, before any credential is stored. **Never run a decrypting read on a parameter that holds a credential**: `--query` filters only the output, not what reaches the process.
   1. As `admin` with `certlab-stage-read-write` on `certlab-stage`, create `/certlab/stage/database/runtime-url` and `/certlab/stage/database/migration-url` in **Systems Manager → Parameter Store**, as step 3 of the [Neon runbook](neon-stage-runbook.md#maintainer-procedure) describes (tier Standard, `SecureString`, KMS key `alias/aws/ssm`, the [standard tags](#naming-and-tags) with `managed-by = manual`), each with the value `not-a-secret`.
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

3. After the credentials are stored, check the final setup with no decrypting read. Run from the repository root, in bash. It checks that both parameters are `SecureString` with `aws/ssm`, that the provisioned policy matches step 1, and that the IAM policy simulator gives `explicitDeny` for each URL:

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

## Budget

Monthly AWS Cost Budget of USD 10 (`certlab-stage-monthly`) for the whole Organization, no account filter. It alerts and does not block:

- actual spend at 50%, 80% and 100%;
- forecasted spend at 100%.

Notifications go to private recipients (the project e-mail and the maintainer). Record only the confirmation of a test or first alert (date and outcome), never the address.

## Region and database parameters

| Parameter | Value | Rationale |
| --- | --- | --- |
| AWS primary region (stage) | `us-east-1` | Lowest cost and broadest availability. CloudFront certificates (ACM) must live there anyway. |
| Neon cloud and region | AWS `aws-us-east-1` | Same region as the stage Lambda. Free plan. |
| PostgreSQL major (stage) | 18 | Neon default. Confirm RDS offers 18 before phase 3. |

Higher latency from Brazil is accepted for stage. Production revisits the region in phase 3.

### PostgreSQL compatibility

- Plain PostgreSQL only. No Neon-only behavior in schema, queries or migrations.
- CI runs migration tests against vanilla PostgreSQL 18. Upgrade stage, CI and production together.
- Runtime uses the pooled endpoint. Migrations and session operations use the direct endpoint.

## Naming and tags

- Names follow `<environment>-certlab-<purpose>`, lowercase with hyphens, for example `stage-certlab-ci-deploy`.
- Globally unique names, such as S3 buckets, add a private random suffix: `stage-certlab-tfstate-<suffix>`. Never publish the suffix (bucket squatting).
- Account names keep their form: `certlab-admin`, `certlab-stage`, later `certlab-prod`. Older governance names, such as the budget `certlab-stage-monthly`, stay.
- Every taggable resource carries these tags (Terraform sets them through the provider default tags):

| Tag | Value |
| --- | --- |
| `project` | `certlab` |
| `environment` | `stage` |
| `managed-by` | `terraform` for Terraform resources, `manual` for console-created governance resources |
| `owner` | `certlab-maintainer` (a role name, not a person's e-mail) |

## Terraform state and CI identity

- The remote state lives in `certlab-stage`: an S3 bucket with versioning and native locking. No state or credentials are committed. Code, bootstrap and recovery: [infra/README.md](../infra/README.md).
- GitHub Actions uses the Environment `stage`. The trust policy is limited to the immutable subject `repo:jlucasgaspar@40281568/certlab-monorepo@1473495363:environment:stage` ([Trust](github-oidc-runbook.md#trust)).
- Pull request workflows and forks never receive AWS credentials. A stage deploy runs from reviewed code on `main`.
- The CI role and its permission boundary: [github-oidc-runbook.md](github-oidc-runbook.md).

## Neon and secrets

- Procedure and verification: [neon-stage-runbook.md](neon-stage-runbook.md). The project is created in the console (the Terraform provider is beta).
- Neon credentials stay in the maintainer's private storage, never in the repository or GitHub.
- Runtime and migration roles store their URLs in SSM Parameter Store as `SecureString`, not in GitHub secrets.
- Secrets Manager waits until rotation, production controls or cross-account access justify it.
- If Terraform provisions secret values, use write-only arguments such as `value_wo` (Terraform 1.11 or later) fed by an `ephemeral` input. A non-ephemeral input can still land in a saved plan.

## Private identifiers

Never published in the repository, issues or pull requests: AWS account IDs and aliases, root and notification e-mails, Neon project IDs, real ARNs, credentials, connection strings and privately chosen globally unique names.

The maintainer keeps them in a password manager. Steps refer to them by role. Terraform receives them from untracked local files or the environment. A pull request records that a step was done and verified, never the value.

## Cost rules for stage

Stage stays close to zero cost. No NAT Gateway, ALB, unneeded public IPv4, RDS or paid service without a justification and a monthly estimate in the pull request.
