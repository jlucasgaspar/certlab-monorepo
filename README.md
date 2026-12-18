# Certlab

Certlab is a gamified, mobile-first learning platform for technical certifications: "Duolingo for certs". Users learn through short interactive exercises, mistakes come back for review, and progress is visible through XP and daily streaks. The first exam built end to end is AWS Certified Cloud Practitioner (CLF-C02). The product vision lives in [docs/vision.md](docs/vision.md).

> **Status:** phase 1. The toolchain, CI and the stage infrastructure are in place, and the API answers `GET /health` in stage. Product features are not implemented yet. Follow the delivery plan in [docs/roadmap.md](docs/roadmap.md).

## Repository layout

```text
certlab/
├── apps/
│   ├── api/          Hono API (see apps/api/README.md)
│   └── web/          Vite + React SPA (placeholder)
├── packages/
│   ├── contracts/    zod schemas shared by API and clients
│   ├── core/         pure domain logic shared by clients
│   ├── tokens/       design tokens
│   └── config/       shared TypeScript, ESLint, Prettier and Vitest presets
├── infra/            Terraform: state bootstrap, the stage environment and modules
├── docs/             design, roadmap, ADRs and contributor guides
├── rules/ commands/ skills/ hooks/ agents/   agent guidance (see AGENTS.md)
└── scripts/          repository, CI and deploy scripts
```

`apps/mobile`, `packages/{ui-web,i18n}` and `content/` are planned for later roadmap phases. Apps may depend on packages; packages never depend on apps. See [docs/design.md](docs/design.md) and [ADR-0002](docs/adr/0002-monorepo.md).

## Prerequisites

- **Node.js 26** (see `.nvmrc`).
- **pnpm**, in the version pinned by the `packageManager` field of `package.json`. See the [pnpm installation guide](https://pnpm.io/installation).
- **gitleaks** on your `PATH`, used by the pre-commit secret scan. On macOS: `brew install gitleaks`. See [docs/git-hooks.md](docs/git-hooks.md).

## Setup

```sh
pnpm install --frozen-lockfile
```

This installs dependencies and registers the local Git hooks.

## Common commands

Run all commands from the repository root. Turborepo runs each task in every workspace that defines it.

| Command                          | What it does                                                    |
| -------------------------------- | --------------------------------------------------------------- |
| `pnpm lint`                      | ESLint with type-aware rules                                    |
| `pnpm typecheck`                 | TypeScript in strict mode                                       |
| `pnpm test`                      | Vitest                                                          |
| `pnpm build`                     | Build every workspace                                           |
| `pnpm format` / `format:check`   | Write or check Prettier formatting                              |
| `pnpm lint:commits`              | Validate every commit of your branch against `main`             |
| `pnpm typecheck:affected`        | Typecheck only workspaces affected by your changes              |
| `pnpm test:affected`             | Test only workspaces affected by your changes                   |
| `pnpm test:hooks`                | Check that the commit message and secret-scan hooks work        |
| `pnpm workspaces`                | List the workspaces                                             |
| `scripts/check-public-repo-hygiene.sh` | Check for private files and personal paths in tracked files |

Before opening a pull request, run `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build` and `pnpm lint:commits`.

## Environments

- **Local:** `pnpm --filter @certlab/api dev` runs the API on `http://localhost:3000`, with Swagger UI at `/docs` and the OpenAPI document at `/openapi.json`. See [apps/api/README.md](apps/api/README.md).
- **Stage:** the API runs on AWS Lambda behind an API Gateway HTTP API at `https://api.stage.certlab.app`, deployed by the GitHub Actions push run of each merge to `main` (a `[skip ci]` push starts no run, and a run superseded by a newer commit does not apply). Only `GET /health` is exposed. The stage Neon PostgreSQL project exists and is first used in phase 1.4. See [docs/stage-api-deploy.md](docs/stage-api-deploy.md).
- **Production** comes in phase 3. See [docs/roadmap.md](docs/roadmap.md) and [ADR-0006](docs/adr/0006-infrastructure-aws-terraform.md).

## Contributing

- Branches are named `lab-<number>-<short-description>`, commits follow [Conventional Commits](https://www.conventionalcommits.org/), and pull requests link their issue and are merged with a merge commit.
- Local Git hooks give fast feedback; CI is the gate. `main` is protected and requires a pull request with all checks green. See [docs/git-hooks.md](docs/git-hooks.md) and [docs/ci.md](docs/ci.md).
- Coding agents and humans follow [AGENTS.md](AGENTS.md). Repository documentation and code are written in English, and the product interface supports English and Brazilian Portuguese.

## Documentation

| Document                                                       | Purpose                                              |
| -------------------------------------------------------------- | ---------------------------------------------------- |
| [docs/vision.md](docs/vision.md)                               | Product vision                                       |
| [docs/design.md](docs/design.md)                               | System design and architecture                       |
| [docs/roadmap.md](docs/roadmap.md)                             | Delivery plan by phase                               |
| [docs/adr/](docs/adr/README.md)                                | Architecture decision records                        |
| [docs/git-hooks.md](docs/git-hooks.md)                         | Local hooks and commit conventions                   |
| [docs/ci.md](docs/ci.md)                                       | CI checks and branch protection                      |
| [docs/issue-writing-standard.md](docs/issue-writing-standard.md) | How to write implementation issues                 |
| [docs/maintainer-local-setup.md](docs/maintainer-local-setup.md) | Public and local configuration boundaries          |
| [docs/stage-api-deploy.md](docs/stage-api-deploy.md)           | Deploy, confirm, diagnose and recover the stage API  |
| [docs/auth-contract.md](docs/auth-contract.md) | Authentication contract and stage rollout (phase 1.4) |
| [docs/github-oidc-runbook.md](docs/github-oidc-runbook.md)     | CI access to AWS through OIDC                        |
| [docs/code-review.md](docs/code-review.md)                     | Pull request preparation, review and fix rounds      |
| [docs/stage-bootstrap.md](docs/stage-bootstrap.md)             | Stage accounts, access, naming and secrets conventions |
| [docs/neon-stage-runbook.md](docs/neon-stage-runbook.md)       | Stage database, roles and grants                     |
| [docs/aws-organization-runbook.md](docs/aws-organization-runbook.md) | AWS governance checks and recovery             |
| [docs/repository-security.md](docs/repository-security.md)     | Repository access, reviews and secrets               |
| [docs/linear-pr-linking.md](docs/linear-pr-linking.md)         | How a pull request closes its Linear issue           |
| [AGENTS.md](AGENTS.md#where-to-find-agent-guidance)            | Agent rules, commands, skills, hooks and roles       |
| [infra/README.md](infra/README.md)                             | Terraform layout and local commands                  |

## Project history and archived records

Use the repository to work with the current system. Use Linear → CertLab → Documents to understand its history, including past decisions, completed research and archived evidence.

- **Repository:** everything needed to build, validate, deploy, diagnose and recover the current version: the procedures and contracts in force. A step that needs internal access says which access and where its setup is described.
- **Linear issue:** the scope, acceptance criteria and delivery evidence of one piece of work, while it is open and after it closes.
- **Linear → CertLab → Documents:** consolidated history by theme, such as completed setup steps, sanitized evidence, dated research, past decisions and the original research backlog. Reading it needs access to the Certlab Linear workspace.

- **Where:** Linear → **CertLab** team → **Documents**. Pages are grouped by theme, not by issue: `Infraestrutura e operação` (AWS, Neon, the stage API deploy and domain, GitHub OIDC), `Processo de engenharia` (how issues and pull requests are linked, where new documents go) and `Produto e pesquisa` (the original research backlog).
- **How to find a page:** search Documents by theme, for example "deploy", "OIDC" or "Neon". Each page ends with an origin section that lists the source references available for it, such as issues, pull requests or runbooks.
- **Index:** issue LAB-48 lists each archived section, with its source file and section in this repository.
- **References from the docs:** when a document here says that a record or a piece of research is archived, it names the source issue (for example LAB-33). Search for that ID in Linear, or open Documents by theme.
