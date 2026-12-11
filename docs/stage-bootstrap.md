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
- The administrator and the tech lead are separate Identity Center identities. Permission sets are assigned to groups, never to individual users, so a future team member only needs to join a group:
  - Group `Admins` holds `admin`, backed by the Certlab project e-mail. It has only `CertlabAdministrator`, on `certlab-admin` and on `certlab-stage`, and uses it through the console. It makes every IAM, Organizations, billing and permission change, and the exceptional bootstrap steps. It has no permanent AWS CLI profile and no read-only assignment. The only exception is the temporary administrator profile described below.
  - Group `TechLeads` holds the maintainer's tech lead user (`joselucas`), backed by the maintainer's personal e-mail. It has `CertlabReadOnly` and `CertlabTechLead` on `certlab-stage`, and no access to `certlab-admin`. `CertlabReadOnly` is the identity used from the terminal. `CertlabTechLead` is used only through the console, to explore and create resources in stage; the need is hands-on exploration that Terraform in CI does not cover. It cannot manage IAM users, roles or policies, Organizations, account settings or the billing of the management account. `PowerUserAccess` still lets it create service-linked roles and does not deny budgets or Savings Plans inside `certlab-stage`, so it is a trusted role and not a hard boundary.
  - Groups for other roles, such as a read-only developer group, are created when a person needs them. A new person gets a user in the right group and the same local profile convention. No new permission set is needed.
- Humans do not create resources as the normal flow. Terraform creates them through CI (see [Terraform state and CI identity](#terraform-state-and-ci-identity)). Anything created by hand in the console, for example during an exceptional bootstrap, is imported into Terraform before it counts as managed, or removed. Production is read-only for humans.
- Three permission sets are defined, each with a distinct purpose:
  - `CertlabReadOnly` for everyday inspection (`ReadOnlyAccess`).
  - `CertlabTechLead` for operating stage resources through the console (`PowerUserAccess`: everything except IAM, Organizations and account management, apart from service-linked roles).
  - `CertlabAdministrator` for administrative changes and the exceptional bootstrap (`AdministratorAccess`), used through the console or, in the two cases below, through a temporary profile.
- The only AWS CLI profile for Certlab is `certlab-stage-read`: it signs in as `joselucas` with `CertlabReadOnly` on `certlab-stage`. Each future account gets the same read-only profile, named `certlab-<account>-read`. No permanent profile exists for Tech Lead, Administrator, the management account or root. `CertlabTechLead` is used only through the console. Agents inspect AWS only with `certlab-stage-read`. See [maintainer-local-setup.md](maintainer-local-setup.md#aws-cli-profile).
- **Temporary administrator profile (explicit exception).** The maintainer may create a temporary AWS CLI profile for `CertlabAdministrator` on `certlab-stage`, signed in as `admin`, for exactly two cases: the one-time bootstrap of the stage state backend and the recovery of that state, both in [infra/README.md](../infra/README.md). The profile has no name in the repository, is created with `aws configure sso`, and is removed when the procedure ends: run `aws sso logout` first, then delete the profile and unset `AWS_PROFILE`. It never stays configured, and agents never use it. The exception does not cover importing the OIDC pieces (see the next point). Any other administrative task runs in the console.
- The administrator must be able to open Billing and Budgets in a temporary session. If it cannot, enable billing access for IAM and Identity Center roles in the management account settings.
- Access to `certlab-prod` is decided in phase 3 with the same model: `Admins` keep `CertlabAdministrator` for emergencies through the console, the tech lead gets `CertlabReadOnly`, and no human gets write access without a recorded decision.
- The management account root user has MFA and no access keys. It is reserved for recovery and for tasks that only root can do. Its e-mail is the Certlab project e-mail, never a personal one.
- Terraform runs in CI through GitHub OIDC. The only exception is the one-time creation of the pieces CI cannot create for itself (the OIDC provider and the CI role). The administrator creates them in the console with `CertlabAdministrator`. Terraform then adopts them with `import` blocks in the configuration, applied by CI through the OIDC role itself, so no human session writes the state and the temporary administrator profile is not used. The OIDC federation work (roadmap item 1.2.4) delivers this adoption; the procedure is in [github-oidc-runbook.md](github-oidc-runbook.md). Until it has run, the console-created pieces are unmanaged and are not treated as managed.
- Centralized root access is enabled for member accounts, and persistent root credentials are removed from them.

## Manual governance

The Organization, Identity Center, the OU, the member account, assignments, centralized root access and the budget are created manually in the console. They are not managed by the public application Terraform. Workloads in `certlab-stage` are managed by Terraform.

Agents do not create, change or delete external resources. The maintainer runs the manual steps, and agents verify read-only. The ordered procedure, the read-only checks, recovery and the periodic review are in [aws-organization-runbook.md](aws-organization-runbook.md).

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
- The first `terraform apply` that creates the backend uses a temporary IAM Identity Center session with `CertlabAdministrator`. After that, the stage environment uses the remote backend, and CI reaches AWS by OIDC.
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
