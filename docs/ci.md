# Continuous integration and branch protection

CI is the quality gate ([ADR-0008](adr/0008-ai-first-guardrails.md)). Local [Git hooks](git-hooks.md) give faster feedback, but nothing merges without a green CI. Review rules: [rules/code-review.md](../rules/code-review.md).

## Workflow

`.github/workflows/ci.yml` runs on pull requests to `main` and on pushes to `main`, with `pnpm install --frozen-lockfile`, the Node.js of `.nvmrc` and the pnpm of `packageManager`. Third-party actions are pinned to commit SHAs.

| Check (job name)     | What it runs |
| -------------------- | --- |
| `Lint`               | `pnpm format:check`, `pnpm lint` and `pnpm test:agent-hooks` (the agent command guard in `hooks/`) |
| `Typecheck`          | `pnpm typecheck` |
| `Test`               | `pnpm --filter @certlab/api db:check` (migration drift) and `pnpm test`, with a `postgres:18.7` service for the database tests of `apps/api` |
| `Build`              | `pnpm build` |
| `Repository hygiene` | `scripts/check-public-repo-hygiene.sh` |
| `Commit messages`    | commitlint over every commit of the pull request (pull requests only) |
| `Secret scan`        | gitleaks over the full history, from a pinned and checksum-verified build |
| `Dependency audit`   | `pnpm audit --audit-level=high` |
| `Terraform`          | `scripts/validate-terraform.sh` (format, validate, offline mocked-provider tests) with a pinned, checksum-verified Terraform (`.github/actions/setup-terraform`), and the tests in `scripts/test/` of the mask, redaction, plan guard, CI policy, smoke and tip check scripts |

- **All nine job names are required status checks of `main`.** Renaming a job means updating the branch protection at the same time.
- The `Terraform` job uses no AWS credentials and never plans or applies `infra`.
- Merges use a merge commit, so every commit message must be a valid Conventional Commit.

## Branch protection

Configured in GitHub settings as the `protect-main` ruleset and a classic branch protection rule. Update this section whenever they change:

- Pull request required; no direct pushes, force pushes or branch deletion.
- All nine checks pass, and the branch is up to date with `main`.
- All conversations resolved.
- At least one Code Owner approval (`@jlucasgaspar` or `@certlab-adm`); a new push dismisses it.
- Merge commits only.
- The classic rule keeps zero required approvals and enforces administrators. The approval lives only in the ruleset.
- **No bypass actor.** Access model and the two-account review: [repository-security.md](repository-security.md).

## AWS workflows

`aws-oidc-smoke.yml` (manual) and `stage-terraform.yml` (every push to `main` and manual) reach AWS through OIDC, only from `main`, in the Environment `stage`. They are not required checks and never run on pull requests.

- `aws-oidc-smoke.yml` assumes the CI role and checks the caller identity without printing it.
- `stage-terraform.yml` plans, guards, migrates, applies the saved plan and smoke-tests: [stage-api-deploy.md](stage-api-deploy.md#automatic-deploy-runbook). The CI role: [github-oidc-runbook.md](github-oidc-runbook.md).

## CodeRabbit

Advisory review of non-draft pull requests to `main` (`.coderabbit.yaml`). It does not replace CI or human review.

- It never requests changes, and its check is **not** required: an outage or rate limit never blocks a merge.
- Only `pnpm-lock.yaml` is excluded. Renovate pull requests are reviewed like any other.
- Out of scope: the coding agent, automatic fixes or commits, auto-merge, Verify/Security.

## Dependency updates

Renovate (`renovate.json5`):

- Weekly, before 09:00 UTC on Mondays, with lock file maintenance.
- Non-major updates grouped in one pull request; each major on its own.
- No automerge: same required checks, merged by a maintainer.
- TypeScript stays below 6.1 until typescript-eslint supports it.
- The gitleaks version in `.github/workflows/ci.yml` is paired with a checksum and updated by hand.
