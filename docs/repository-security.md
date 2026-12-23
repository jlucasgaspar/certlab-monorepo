# Repository access, reviews and secrets

Certlab is a public repository on a personal GitHub account. Anyone can read, fork and propose changes. Only granted accounts can change settings, create secrets, push or merge. These controls live in GitHub settings, not in code: **update this page whenever the settings change.** Checks: [ci.md](ci.md). Decision behind human review: [ADR-0008](adr/0008-ai-first-guardrails.md).

## Access model

- **`@jlucasgaspar`** (the maintainer) has admin access.
- **`@certlab-adm`** is a second account of the same maintainer, with `write`, the lowest role whose approval counts for the Code Owner rule. Not admin, not a bypass actor. Named exception, reviewed by 2027-03-01: write access lets it change a workflow on a branch, so it sits inside the trust boundary of the repository secrets. The stage secrets live in the Environment `stage`, which accepts `main` only.
- Each account has its own 2FA or passkey and never shares a session or token. No other collaborators, pending invitations or deploy keys.
- Anyone with write access can use the repository secrets. Grant write only by named exception, with a justification and a review date, recorded here.
- GitHub Apps and integrations (**Settings → Integrations**) are limited to this repository and the permissions they need. Remove unused ones.
- Agents authenticate with the maintainer's credentials. They never merge, never approve and never use `@certlab-adm`.

## Review of changes to `main`

The `protect-main` ruleset applies to `main`:

- Pull request required, with at least one Code Owner approval. `.github/CODEOWNERS` assigns every path to `@jlucasgaspar` and `@certlab-adm`.
- A new commit dismisses the approval; the latest push must be approved.
- All review conversations resolved.
- The nine required checks of [ci.md](ci.md), with the branch up to date.
- Merge commits only, no force pushes, no branch deletion.
- No bypass actor: not the admin role, not either account, no GitHub App, no workflow.

### Review model: two maintainer accounts

A pull request opened by one Code Owner account needs the approval of the other. Routine pull requests are opened by `@jlucasgaspar` and approved by `@certlab-adm` in a separate session. Only the maintainer merges.

Both accounts belong to the same person: this separates duties and prevents an accidental merge, but it is **not** an independent review. Add a second person as reviewer when the project has one.

Rules:

- `@certlab-adm` does not author commits or open routine pull requests.
- Never add a bypass actor or remove the approval rule to unblock a merge. Fix the check, get the approval, or recover a lost account through GitHub first. Keep each account's 2FA recovery codes or second passkey in the private store.
- A `.github/CODEOWNERS` change takes effect only after merge (GitHub reads the base branch).
- **After changing `CODEOWNERS`, the collaborators or the ruleset,** test on a controlled pull request that touches a covered path:
  1. Wait for all required checks.
  2. Confirm GitHub requests the other account and blocks the merge until it approves.
  3. After the approval, confirm only checks can block.
  4. Push a content change and confirm the approval is dismissed.

## GitHub Actions

- The default `GITHUB_TOKEN` is read-only. Actions cannot create or approve pull requests.
- Every workflow declares `permissions`. `ci.yml` uses `contents: read`. The two AWS workflows declare `permissions: {}` and grant `id-token: write` only to their `stage` job (`stage-terraform.yml` adds `contents: read`).
- Third-party actions only from an allow-list (`actions/checkout`, `actions/setup-node`, `pnpm/action-setup`, `aws-actions/configure-aws-credentials`), pinned to a full commit SHA (enforced).
- First-time fork contributors wait for approval. Fork pull requests get no secrets and a read-only token.
- No `pull_request_target`. No workflow combines a secret with untrusted pull request code.
- Only `aws-oidc-smoke.yml` and `stage-terraform.yml` reach AWS, only from `main`, in the Environment `stage` ([github-oidc-runbook.md](github-oidc-runbook.md)).

### Environment `stage`

- Deployment branches: `main` only, no administrator bypass.
- Its immutable OIDC subject `repo:jlucasgaspar@40281568/certlab-monorepo@1473495363:environment:stage` is the only one the AWS CI role trusts. Keep `use_immutable_subject` on: turning it off breaks AWS access.
- No pull request workflow declares it.

## Security features

| Feature                       | State                                       |
| ----------------------------- | ------------------------------------------- |
| Secret scanning               | Enabled                                     |
| Push protection               | Enabled                                     |
| Dependency graph              | Enabled (public repository default)         |
| Dependabot alerts             | Enabled                                     |
| Dependabot security updates   | Enabled                                     |
| Private vulnerability reports | Enabled (see [SECURITY.md](../SECURITY.md)) |

Renovate keeps dependencies current ([ci.md](ci.md)). Dependabot only reacts to advisories.

## Secrets and variables inventory

Name, purpose, scope, consumer and owner, never a value. Credentials live only as GitHub Actions secrets, never as variables, `.env` files, logs, artifacts, docs or commits.

| Name | Type | Purpose | Scope | Consumer | Owner |
| --- | --- | --- | --- | --- | --- |
| `AWS_ROLE_ARN` | Secret | ARN of the CI role assumed through OIDC | Environment `stage` | `aws-oidc-smoke.yml`, `stage-terraform.yml` | `@jlucasgaspar` |
| `AWS_ACCOUNT_ID` | Secret | `certlab-stage` account ID, masked in logs | Environment `stage` | `aws-oidc-smoke.yml`, `stage-terraform.yml` | `@jlucasgaspar` |
| `TF_STATE_BUCKET` | Secret | Terraform state bucket name | Environment `stage` | `stage-terraform.yml` | `@jlucasgaspar` |
| `STAGE_PLAN_DIGEST_KEY` | Secret | Key of the [reviewed plan digest](stage-api-deploy.md#reviewed-plan-digest) | Environment `stage` | `stage-terraform.yml` | `@jlucasgaspar` |
| `AWS_REGION` | Variable | `us-east-1`, not private | Environment `stage` | `aws-oidc-smoke.yml`, `stage-terraform.yml` | `@jlucasgaspar` |

None is a credential (AWS uses temporary OIDC credentials). They are secrets so they stay masked. Rotate only when the underlying resource changes.

## External services inventory

Purpose, owner, plan and consumers, never a value, identifier or connection string. Their credentials live in the maintainer's private store.

| Service | Purpose | Plan | Owner | Consumers | Details |
| --- | --- | --- | --- | --- | --- |
| Neon (one stage project) | PostgreSQL for stage | Free | `@jlucasgaspar` | Stage Lambda and the migration step | [neon-stage-runbook.md](neon-stage-runbook.md) |
| Resend (domain `stage.certlab.app`) | Auth emails of stage: confirmation, resend and password reset | Free | `@jlucasgaspar` | Stage Lambda | Receives the recipient address and the message of each send, so it is a recipient of personal data for the inventory of phase 1.5. [stage-auth-email.md](../commands/stage-auth-email.md) |

## Periodic review

Before each roadmap phase wrap-up and after any maintainer change, review this page, the collaborators, the apps, the secrets and the Actions settings, as a recurring checklist in the issue tracker. Record only the date and the outcome.
