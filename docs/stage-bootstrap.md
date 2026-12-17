# Stage bootstrap conventions

This page records the approved decisions for bootstrapping the stage environment (roadmap phase 1.2). The implementation issues that follow (AWS Organization, Terraform foundation, OIDC, Neon) apply these decisions and must not choose alternatives. A change to any decision needs new evidence and an explicit maintainer decision, recorded here. See [ADR-0006](adr/0006-infrastructure-aws-terraform.md) for the underlying choices and [design.md](design.md) section 6 for the architecture.

The repository is public. This page contains no account IDs, aliases, e-mail addresses, project IDs, ARNs, credentials or connection strings. See [Private identifiers](#private-identifiers).

## AWS accounts

- A Certlab-controlled AWS Organization holds the accounts.
- The **management account**, named `certlab-admin`, is used only for AWS Organizations, billing, AWS Budgets and IAM Identity Center. No Certlab workload runs in it.
- The organizational unit `Workloads` contains the member account `certlab-stage`.
- `certlab-prod` is deferred to phase 3. Security Tooling, Log Archive, Control Tower and a corporate landing zone are out of scope.
- The maintainer's personal AWS account stays outside the Organization. Human access never relies on it.

## Human access and root

- Humans sign in through IAM Identity Center with temporary sessions and MFA. No long-lived access keys exist for people or workloads.
- All human access goes through one Identity Center identity owned by the Certlab project. Decided by the maintainer on 2026-12-11 (LAB-47), replacing the LAB-27 model with a separate tech lead identity. Permission sets are assigned to groups, never to individual users, so a future team member only needs to join a group:
  - Group `Admins` holds `admin`, backed by the Certlab project e-mail. It is the only human identity with access to the Organization, and no personal identity of the maintainer exists in Identity Center. It has `certlab-admin-read-write` on `certlab-admin`, and `certlab-stage-read-write` and `certlab-stage-read` on `certlab-stage`.
  - The maintainer opens the AWS access portal in a dedicated Certlab browser profile. It only keeps the sessions apart and is not an access control: authorization comes from the Identity Center assignments.
  - Groups for other roles, such as a read-only developer group, are created when a person needs them. A new person gets a user in the right group and the same local profile convention.
- Humans do not create resources as the normal flow. Terraform creates them through CI (see [Terraform state and CI identity](#terraform-state-and-ci-identity)). Anything created by hand in the console, for example during an exceptional bootstrap, is imported into Terraform before it counts as managed, or removed. Production is read-only for humans.
- Three permission sets are defined. Each one is named after its account, and the name is what the access portal shows as the role:
  - `certlab-admin-read-write` for governance of the management account: Organizations, Identity Center, billing and budgets (`AdministratorAccess`), through the console only.
  - `certlab-stage-read-write` for administrative changes in stage, console work in stage and the exceptional bootstrap (`AdministratorAccess`), used through the console or, in the two cases below, through a temporary profile. It replaces the former `PowerUserAccess` console role, so it also allows IAM changes: use it only when the console needs it.
  - `certlab-stage-read` for everyday inspection of stage (`ReadOnlyAccess`), plus the inline policy of [No secret values for the read profile](#no-secret-values-for-the-read-profile). It is the only level used from the terminal.
- The only AWS CLI profile for Certlab is `certlab-stage-read`: it signs in as `admin` with the `certlab-stage-read` permission set on `certlab-stage`. Each future account gets the same read-only profile, named `certlab-<account>-read`. No permanent profile exists for a `read-write` permission set, the management account or root. Agents inspect AWS only with `certlab-stage-read`. See [maintainer-local-setup.md](maintainer-local-setup.md#aws-cli-profile).
- **Temporary administrator profile (explicit exception).** The maintainer may create a temporary AWS CLI profile for `certlab-stage-read-write` on `certlab-stage`, signed in as `admin`, for exactly two cases: the one-time bootstrap of the stage state backend and the recovery of that state, both in [infra/README.md](../infra/README.md). The profile has no name in the repository, is created with `aws configure sso`, and is removed when the procedure ends: run `aws sso logout` first, then delete the profile and unset `AWS_PROFILE`. It never stays configured, and agents never use it. The exception does not cover importing the OIDC pieces (see the next point). Any other administrative task runs in the console.
- The administrator must be able to open Billing and Budgets in a temporary session. If it cannot, enable billing access for IAM and Identity Center roles in the management account settings.
- Access to `certlab-prod` is decided in phase 3 with the same model: per-account permission sets for `Admins`, human write access only for console emergencies, under a recorded decision.
- The management account root user has MFA and no access keys. It is reserved for recovery and for tasks that only root can do. Its e-mail is the Certlab project e-mail, never a personal one.
- Terraform runs in CI through GitHub OIDC. The only exception is the one-time creation of the pieces CI cannot create for itself (the OIDC provider and the CI role). The administrator creates them in the console with `certlab-stage-read-write`. Terraform then adopts them with `import` blocks in the configuration, applied by CI through the OIDC role itself, so no human session writes the state and the temporary administrator profile is not used. The OIDC federation work (roadmap item 1.2.4) delivers this adoption; the procedure is in [github-oidc-runbook.md](github-oidc-runbook.md). Until it has run, the console-created pieces are unmanaged and are not treated as managed.
- Centralized root access is enabled for member accounts, and persistent root credentials are removed from them.

## Manual governance

The Organization, Identity Center, the OU, the member account, assignments, centralized root access and the budget are created manually in the console. They are not managed by the public application Terraform. Workloads in `certlab-stage` are managed by Terraform.

Agents do not create, change or delete external resources. The maintainer runs the manual steps, and agents verify read-only.

Conventions in force for that governance, beyond the sections above:

- **Identity Center** is a single-Region instance in `us-east-1`, tied to the Organization; its primary region cannot be changed later. MFA is required at every sign-in (always-on), with an authenticator app or a security key.
- **Permission sets** use only the AWS managed policies named above, with no customer-managed policy and no inline policy other than the deny on `certlab-stage-read` below. Sessions last 1 hour for `certlab-admin-read-write` and `certlab-stage-read-write`, and up to 8 hours for `certlab-stage-read`.
- **Root.** The management account root has two registered MFA devices, a tested MFA sign-in and no access keys. Member accounts use centralized root access and keep no persistent root credentials.
- **Budget recipients** must be confirmed and active; a pending recipient does not count. The budget also has no account filter (see [Budget](#budget)).
- **Accounts.** Only `certlab-admin` and `certlab-stage` exist until a decision adds `certlab-prod`.

The read-only checks, recovery, exceptional root use and the periodic review are in [aws-organization-runbook.md](aws-organization-runbook.md). The record of the initial setup and of the access migrations is archived in Linear (LAB-21, LAB-27 and LAB-47; see [where to find it](../README.md#project-history-and-archived-records)).

### No secret values for the read profile

`ReadOnlyAccess` includes `ssm:Get*`, and a `SecureString` parameter with the AWS managed key `aws/ssm` needs no key policy change to be decrypted. Without a deny, the `certlab-stage-read` profile that agents use could read the database URLs of [Neon and secrets](#neon-and-secrets). Parameter Store decrypts a `SecureString` with `kms:Decrypt` and the encryption context `PARAMETER_ARN`, the ARN of the parameter, so one inline policy on the permission set blocks the decryption of every parameter of the account and keeps the metadata (name, type, key, tags and version) readable. The maintainer decided this on 2026-12-17 (LAB-52).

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

2. Prove the deny on the final parameter names, with a non-secret value, before any credential is stored. `--query` filters only what the CLI prints, so a decrypting read of a real credential would bring it into the process if the deny were missing: never run a decrypting read on a parameter that holds a credential.
   1. As `admin` with `certlab-stage-read-write` on `certlab-stage`, create `/certlab/stage/database/runtime-url` and `/certlab/stage/database/migration-url` in **Systems Manager → Parameter Store**, as the [Neon runbook](neon-stage-runbook.md#maintainer-procedure) describes in step 3 (tier Standard, type `SecureString`, KMS key `alias/aws/ssm`, the [standard tags](#naming-and-tags) with `managed-by = manual`), each with the value `not-a-secret`.
   2. After a new sign-in of the read profile (`aws sso login --profile certlab-stage-read`), run this block. It works the same from bash, zsh and fish. It first checks, by metadata only, that `/certlab/stage/database` holds exactly the two new parameters, both at version 1 (never edited), and stops before any decrypting read otherwise. Then it passes only when each read fails with an explicit deny on `kms:Decrypt`: a success, a `ParameterNotFound`, an empty path or another error fails it. It prints no value and no error text, because the error contains the key ARN:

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

      Expect the `metadata:` line and five `denied:` lines. Only then replace each value with its credential (step 3 of the Neon runbook).

3. After the credentials are stored, check the final setup without any decrypting read. Run it from the repository root, in bash. It checks that both parameters are `SecureString` with `aws/ssm`, that the policy provisioned on the role of the read profile in `certlab-stage` is the document of step 1 (compared by meaning with `scripts/compare-iam-policy.sh`), and that the IAM policy simulator gives `explicitDeny` for `kms:Decrypt` with the encryption context of each URL. It prints only fixed messages:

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

   Expect two `metadata:` lines, the `policy:` line and two `simulated explicitDeny:` lines. A `FAIL` on the policy or the simulation means the deny may no longer apply: stop, fix the permission set, and run step 2 again on new `not-a-secret` parameters before storing any credential.

## Budget

A monthly AWS Cost Budget of USD 10 (`certlab-stage-monthly`) applies to the whole Organization, with no account filter. The management account runs no workloads, so the cost is the stage cost. It alerts and does not block spending. The alerts are:

- actual spend at 50%, 80% and 100%;
- forecasted spend at 100%.

Notifications go to private recipients (the project e-mail and the maintainer). The maintainer confirms receipt of a test or first alert and records only that confirmation (date and outcome) in the pull request or issue, never the address.

## Region and database parameters

| Parameter | Value | Rationale |
|---|---|---|
| AWS primary region (stage) | `us-east-1` | Lowest cost, broadest and earliest service availability for the phase 1 services (Lambda, HTTP API, S3, CloudFront, SSM). CloudFront certificates (ACM) must live in `us-east-1` regardless. |
| Neon cloud and region | AWS `aws-us-east-1` | Same region as the stage Lambda, so runtime queries stay inside one region and the network distance is minimal. Available on the free plan. |
| PostgreSQL major (stage) | 18 | Current Neon default. Decided by the maintainer on 2026-11-30, replacing the earlier choice of 17 before any schema existed. Confirm that RDS offers 18 before phase 3, so stage and production stay on the same major. |

The latency from a phone in Brazil to `us-east-1` is higher than to `sa-east-1`. This is accepted for stage because the environment is used by one person and cost matters more. Revisit the region for production in phase 3 with its own decision.

### PostgreSQL compatibility

- Stay on plain PostgreSQL features. Do not depend on Neon-only behavior in schema, queries or migrations.
- Run migration tests in CI against vanilla PostgreSQL 18, the same major as stage. Upgrade stage, CI and production together when the major changes.
- Runtime connections use the Neon pooled endpoint. Migrations and operations that need a continuous session use the direct endpoint.

## Naming and tags

- Resource names follow `<environment>-certlab-<purpose>`, lowercase and hyphen-separated, for example `stage-certlab-ci-deploy` and, in production, `prod-certlab-ci-deploy`. The environment comes first so a console listing groups resources by environment.
- Names that AWS requires to be globally unique, such as S3 buckets, add a random suffix supplied privately: `<environment>-certlab-<purpose>-<suffix>`, for example `stage-certlab-tfstate-<suffix>`. Never publish the suffix. A predictable global name can be claimed by someone else before it is created (bucket squatting), and a state bucket owned by another account would receive the state.
- Account names are governance names and keep their form: `certlab-admin`, `certlab-stage` and, later, `certlab-prod`. Manual governance resources created before this convention, such as the budget `certlab-stage-monthly`, keep their names.
- Every taggable resource carries these tags:

| Tag | Value |
|---|---|
| `project` | `certlab` |
| `environment` | `stage` |
| `managed-by` | `terraform` for Terraform resources, `manual` for console-created governance resources |
| `owner` | `certlab-maintainer` (a role name, not a person's e-mail) |

Terraform sets these through the provider's default tags.

## Terraform state and CI identity

- The remote state backend lives in `certlab-stage`: an S3 bucket with versioning and native state locking. No state or credentials are committed. The code, the bootstrap procedure and the recovery steps are in [infra/README.md](../infra/README.md).
- The first `terraform apply` that creates the backend used a temporary IAM Identity Center session with the stage administrator permission set (then `CertlabAdministrator`, now `certlab-stage-read-write`). After that, the stage environment uses the remote backend, and CI reaches AWS by OIDC.
- GitHub Actions uses the GitHub Environment `stage`. The role trust policy is limited to the exact immutable subject `repo:jlucasgaspar@40281568/certlab-monorepo@1473495363:environment:stage`. Decided by the maintainer on 2026-12-01, replacing the name-only subject `repo:jlucasgaspar/certlab:environment:stage`: the repository issues the immutable format, which also includes the owner and repository IDs, so a recreated account or repository with the same name cannot assume the role. After the repository was renamed from `certlab` to `certlab-monorepo`, LAB-45 updated the subject; the IDs did not change.
- Pull request workflows and forks never receive AWS credentials. A stage deploy runs from reviewed code on `main`.
- The CI role, its permission boundary, the rule for widening it and the phase 1.3 deploy contract are in [github-oidc-runbook.md](github-oidc-runbook.md).

## Neon and secrets

- The ordered procedure, verification and phase 1.4 handoff are in [neon-stage-runbook.md](neon-stage-runbook.md).
- The Neon project is created manually in the console. The official `neondatabase/neon` Terraform provider is outside phase 1.2 because it is still beta and needs an extra API key.
- The initial Neon credentials stay in the maintainer's private storage, never in the repository or in GitHub.
- In phase 1.4, create separate runtime and migration roles and store their connection URLs in SSM Parameter Store as `SecureString`. They do not go in GitHub secrets.
- Secrets Manager is reserved for when automatic rotation, production controls or cross-account access justify its cost and complexity.
- If Terraform provisions secret values in the future, use write-only arguments such as `value_wo` (Terraform 1.11 or later) fed by an `ephemeral` input variable or ephemeral resource. A write-only argument alone keeps the value out of state, but a non-ephemeral input can still be stored in a saved plan.

## Private identifiers

The following values are never published in this repository, in issues or in pull requests:

- AWS account IDs and aliases, root and notification e-mail addresses, Neon project IDs, real ARNs, credentials, connection strings and privately chosen globally unique names.

The maintainer keeps them in private storage (a password manager). Implementation steps refer to them by role, for example "the stage account e-mail alias". Terraform receives any needed identifier from untracked local variable files or the environment at apply time. A pull request records only that a step was done and verified, not the value.

## Cost rules for stage

Stage stays close to zero cost. Avoid NAT Gateway, ALB, unnecessary public IPv4 addresses, RDS and any paid service without a justification and a monthly estimate in the pull request.
