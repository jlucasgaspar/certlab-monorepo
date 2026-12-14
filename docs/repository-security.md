# Repository access, reviews and secrets

Certlab is a public repository on a personal GitHub account. Anyone can read it, fork it and propose changes. Only people with granted access can change settings, create secrets, push or merge. This page records the controls that are configured in GitHub (they are not versioned in code), so update it whenever the settings change. See [ci.md](ci.md) for the checks and [ADR-0008](adr/0008-ai-first-guardrails.md) for the decision behind human review.

## Access model

- The maintainer (`@jlucasgaspar`) has admin access. `@certlab-adm` is a second account controlled by the same maintainer, with the `write` role, the lowest role whose approval counts for the Code Owner rule. It has no admin access and is not a bypass actor. Named exception, reviewed by 2027-03-01: write access is the lowest role whose approval counts, and it lets the account change a workflow on a branch, so it sits inside the trust boundary of the repository secrets. The only repository-level secret is `DISCORD_WEBHOOK_URL`; the stage AWS and Terraform secrets live in the Environment `stage`, which accepts `main` only. Each account uses its own authentication protected by 2FA or a passkey and never shares a session or token with the other. There are no other collaborators, no pending invitations and no deploy keys.
- Treat anyone with write access as able to use the repository secrets, because they can change a workflow on a branch. Grant write access only by named exception, with a justification and a review date, and record it here.
- Review the installed GitHub Apps and other integrations under **Settings → Integrations**. Each one must be limited to this repository and to the permissions it needs. Remove the ones that are not used.
- The maintainer reviewed the installed GitHub Apps and integrations on 2026-11-27 and confirmed they are limited to this repository.
- Agents authenticate with the maintainer's credentials. They never merge, never approve pull requests and never use `@certlab-adm`.

## Review of changes to `main`

The `protect-main` ruleset applies to `main`.

Settings:

- Pull request required, with at least one approval from a Code Owner. `.github/CODEOWNERS` assigns every path to `@jlucasgaspar` and `@certlab-adm`, including the file itself and `.github/`. An approval from any other account does not satisfy the rule.
- A new commit after the approval dismisses it, and the latest push must be approved.
- All review conversations resolved.
- The nine required checks from [ci.md](ci.md), with the branch up to date.
- Merge commits only, no force pushes and no branch deletion.
- No bypass actor: not the repository admin role, not either maintainer account, no GitHub App and no workflow.

The bypass actor was removed on 2026-12-01, after a controlled pull request showed that the approval of `@certlab-adm` counts as a Code Owner approval and that a content-changing push dismisses it. The ruleset has no bypass actor. The reverse direction (`@certlab-adm` as author, `@jlucasgaspar` as approver) is covered by the same `CODEOWNERS` rules and was not exercised with a pull request, because `@certlab-adm` does not open routine pull requests.

### Review model: two maintainer accounts

GitHub does not let an author approve their own pull request. Each pull request is therefore approved by the other Code Owner account: a pull request opened by `@jlucasgaspar` needs the approval of `@certlab-adm`, and the reverse. Routine pull requests are opened by `@jlucasgaspar`, and `@certlab-adm` reviews and approves them in a separate session. Only the maintainer merges.

Both accounts belong to the same maintainer. This separates duties and prevents merging by accident without a review, but it is **not** an independent review by a second person. The control from [ADR-0008](adr/0008-ai-first-guardrails.md) that a human other than the author approves every change is met only in that operational sense. Bring in a second person as a reviewer when the project has one.

History: from 2026-11-27 until the phase 1.2 wrap-up, the repository admin role was a bypass actor in `pull_request` mode, because the sole maintainer was the only Code Owner. That bypass was removed on 2026-12-01 and is no longer accepted or available.

Rules:

- Agents and automation never merge, never approve and never act as `@certlab-adm`.
- `@certlab-adm` does not author commits or open routine pull requests.
- Do not add a bypass actor to unblock a merge. Fix the failing check or get the approval.
- Keep the 2FA recovery codes or a second passkey of each account in the maintainer's private store. If access to `@certlab-adm` is lost, recover the account through GitHub before merging anything; do not re-add a bypass actor or remove the approval rule to unblock a merge.
- After changing `.github/CODEOWNERS`, the collaborators or the ruleset, test the review flow on a controlled pull request that changes at least one path covered by the owner rule that changed (for example a file under `.github/`), or, when only the ruleset or the collaborators changed, a path covered by any existing owner rule. Wait until all required checks pass. Confirm that GitHub requests a review from the other account and that the pull request stays blocked until that account approves. After the approval, confirm that no review requirement remains and that only checks can block the merge. Push a commit that changes content and confirm that the approval is dismissed.
- A change to `.github/CODEOWNERS` takes effect only after it is merged, because GitHub reads the file from the base branch.

## GitHub Actions

- The default `GITHUB_TOKEN` is read-only and Actions cannot create or approve pull requests.
- Every workflow declares `permissions` explicitly. `ci.yml` uses `contents: read`; the Discord workflow uses `permissions: {}`. The two AWS workflows declare `permissions: {}` at the top and grant `id-token: write` only to their `stage` job (`stage-terraform.yml` adds `contents: read` for the checkout).
- Third-party actions are allowed only from an explicit list (`actions/checkout`, `actions/setup-node`, `pnpm/action-setup`, `aws-actions/configure-aws-credentials`) and must be pinned to a full commit SHA. GitHub enforces the SHA pinning.
- Workflows from forks wait for maintainer approval when the author is a first-time contributor. Fork pull requests handled by `pull_request` workflows (CI) receive no secrets and a read-only token. The only exception is the Discord workflow: `pull_request_target` runs the workflow file from `main` with the secret available, which is safe only because it never runs pull request code.
- `discord-pr-notifications.yml` uses `pull_request_target` and reads a repository secret. It never checks out or runs code from the pull request. No workflow may combine a secret with code from an untrusted pull request.
- `aws-oidc-smoke.yml` and `stage-terraform.yml` are the only workflows that reach AWS. They run only from `main` (`stage-terraform.yml` on every push to `main` and by manual dispatch, `aws-oidc-smoke.yml` by manual dispatch), in the GitHub Environment `stage`, and they read only that environment's secrets. See [github-oidc-runbook.md](github-oidc-runbook.md).

### Environment `stage`

- Deployment branches: `main` only, with no administrator bypass of the protection rules.
- Its immutable OIDC subject `repo:jlucasgaspar@40281568/certlab-monorepo@1473495363:environment:stage` is the only one the AWS CI role trusts. The repository keeps `use_immutable_subject` enabled; turning it off changes the subject and breaks AWS access.
- No pull request workflow declares it.

## Security features

| Feature                        | State                                  |
| ------------------------------ | -------------------------------------- |
| Secret scanning                | Enabled                                |
| Push protection                | Enabled                                |
| Dependency graph               | Enabled (public repository default)    |
| Dependabot alerts              | Enabled                                |
| Dependabot security updates    | Enabled                                |
| Private vulnerability reports  | Enabled (see [SECURITY.md](../SECURITY.md)) |

Renovate keeps dependencies current (see [ci.md](ci.md)). Dependabot security updates only react to advisories.

## Secrets and variables inventory

Record the name, purpose, scope, consumer, owner and rotation procedure. Never record a value. Credentials live only as GitHub Actions secrets: never as Actions variables, `.env` files, logs, artifacts, documentation or committed content.

| Name                  | Type   | Purpose                                              | Scope      | Consumer                                         | Owner         |
| --------------------- | ------ | ---------------------------------------------------- | ---------- | ------------------------------------------------ | ------------- |
| `DISCORD_WEBHOOK_URL` | Secret | Incoming webhook for pull request open/merge notices | Repository | `.github/workflows/discord-pr-notifications.yml` | `@jlucasgaspar` |
| `AWS_ROLE_ARN` | Secret | ARN of the CI role assumed through OIDC | Environment `stage` | `aws-oidc-smoke.yml`, `stage-terraform.yml` | `@jlucasgaspar` |
| `AWS_ACCOUNT_ID` | Secret | `certlab-stage` account ID, masked in logs and checked by the credentials action | Environment `stage` | `aws-oidc-smoke.yml`, `stage-terraform.yml` | `@jlucasgaspar` |
| `TF_STATE_BUCKET` | Secret | Name of the Terraform state bucket | Environment `stage` | `stage-terraform.yml` | `@jlucasgaspar` |
| `STAGE_PLAN_DIGEST_KEY` | Secret | Random key of the reviewed plan digest of a manual apply ([stage-api-deploy.md](stage-api-deploy.md#reviewed-plan-digest)) | Environment `stage` | `stage-terraform.yml` | `@jlucasgaspar` |
| `AWS_REGION` | Variable | AWS region of stage (`us-east-1`), not private | Environment `stage` | `aws-oidc-smoke.yml`, `stage-terraform.yml` | `@jlucasgaspar` |

None of these is a credential: AWS access uses temporary OIDC credentials, and no AWS access key exists in GitHub. The role ARN, account ID and bucket name are private identifiers, so they are secrets to keep them masked. Rotate them only when the underlying resource changes.

## External services inventory

Record the purpose, owner, plan and consumers of services outside GitHub. Never record a value, an identifier or a connection string. Credentials of these services live in the maintainer's private store, not in GitHub.

| Service                     | Purpose                              | Plan | Owner           | Consumers                                                                 | Details                                          |
| --------------------------- | ------------------------------------ | ---- | --------------- | ------------------------------------------------------------------------- | ------------------------------------------------ |
| Neon (one stage project)    | PostgreSQL for the stage environment | Free | `@jlucasgaspar` | Stage Lambda (runtime, from phase 1.4) and the migration workflow (from phase 1.4) | [neon-stage-runbook.md](neon-stage-runbook.md) |

### Rotating or revoking `DISCORD_WEBHOOK_URL`

If the URL may have leaked (pasted in chat, an issue, a log or anywhere public), revoke it first. Deleting the webhook is what invalidates the old URL.

1. In Discord, open the channel settings, then **Integrations → Webhooks**, and **delete** the old webhook.
2. Create a new webhook in the same channel.
3. Store the new URL with `gh secret set DISCORD_WEBHOOK_URL`, pasting it at the prompt so it stays out of shell history.
4. Open a pull request and confirm that the notification arrives and the workflow log shows no URL.

For a routine rotation without suspected exposure, create the new webhook and update the secret first, then delete the old webhook once the new one is confirmed. Do not rotate only to produce evidence.

## Periodic review

Review this page, the collaborators, the installed apps, the secret inventory and the Actions settings before each roadmap phase wrap-up and after any change of maintainers.
