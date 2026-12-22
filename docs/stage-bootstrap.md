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
- **Temporary administrator profile (exception).** Only for the one-time bootstrap and the recovery of the stage state backend ([infrastructure.md](infrastructure.md)). Unnamed in the repository, created with `aws configure sso`, removed at the end (`aws sso logout`, delete the profile, unset `AWS_PROFILE`). Agents never use it. Every other administrative task runs in the console.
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

2. Prove the deny on `not-a-secret` values before any credential is stored, then check the final setup with no decrypting read: [`commands/stage-read-profile-deny.md`](../commands/stage-read-profile-deny.md) (steps 2 and 3). **Never run a decrypting read on a parameter that holds a credential.**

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

- The remote state lives in `certlab-stage`: an S3 bucket with versioning and native locking. No state or credentials are committed. Code, bootstrap and recovery: [infrastructure.md](infrastructure.md).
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
