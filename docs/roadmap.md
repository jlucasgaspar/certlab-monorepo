# Certlab — MVP Roadmap

Five phases. Everything lands in **stage** first, the cheapest way that is still done properly. Production comes only after the product is real and used daily.

- **Source of truth for the work:** Linear. Each phase and workstream is tracked there as tickets; this page keeps only the goal and the exit check.
- **Exit check:** what must be true before the next phase starts.
- Architecture is in [design.md](design.md); decisions are in the [ADRs](adr/CONTEXT.md).

## Phase 1 — Foundation, auth and the deploy pipeline (stage)

**Goal:** a repository where AI agents can safely open pull requests, and a login that works on a real URL.

| Step | Scope | Status (reconciled at each wrap-up) |
|---|---|---|
| 1.1 Repository foundation | Monorepo, strict TypeScript, lint, tests, Git hooks, CI, protected `main`, Renovate, repository hardening | Done |
| 1.2 Infrastructure bootstrap | AWS account hygiene and budgets, Terraform remote state, GitHub OIDC role, Neon project | Done |
| 1.3 Walking skeleton | `GET /health` on `https://api.stage.certlab.app`, deployed by CI on every merge ([stage-api-deploy.md](stage-api-deploy.md)); structured logs with request id | Done |
| 1.4 Authentication (backend) | Better Auth (email and password, Google, GitHub, sessions, reset, deletion), migrations in CI, auth rate limits, stage error alarms, read-only database access for agents ([auth-contract.md](auth-contract.md)) | Open |
| 1.5 Privacy baseline | Personal-data inventory, retention schedule, deletion behavior, cookie and SDK inventory, a stage privacy notice in `en` and `pt-BR` before anyone beyond the maintainer is invited | Open |
| 1.6 Web UI | Vite + React app with design tokens, localization in `en` and `pt-BR`, Welcome, sign-up, sign-in, reset and an empty "bench" screen, deployed to S3 + CloudFront | Open |
| 1.7 AI workflow | Linear tickets from the [issue writing rule](../rules/issue-writing.md); the loop ticket → pull request → CI → human review → merge → stage deploy | Open |

**Exit check:** from a phone, on the stage URL, you can sign up, sign in, reset your password and delete your account; the data inventory, retention rules and privacy notice match that behavior; every change reached stage through a reviewed pull request with green CI.

## Phase 2 — The learning product (stage)

**Goal:** study CLF-C02 for real on your phone.

**Scope:** question content as code and a seed pipeline (AI-assisted, human-reviewed, never copied from exam dumps); exam picker; lab trail; lab sessions with server-side answer validation and re-queued wrong answers; the seven question kinds; the `answer_attempt` event log; Errata and Retest; XP, levels and a timezone-aware streak; profile with language preference; PWA; desktop layout; an end-to-end smoke of the core loop.

**Exit check:** you complete CLF-C02 labs daily on the stage PWA; Errata and streak behave correctly; no known data-loss bugs.

## Phase 3 — Production

**Goal:** everything built so far running in production, properly, at low cost. It comes before the native app because the stores review the app against a real backend and store rules depend on it.

**Scope:** an ADR for the production API runtime; Terraform `envs/prod` (RDS, API, S3 + CloudFront, domain and TLS); content migration from stage (stage users stay in stage); backups with a tested restore; alarms on errors, latency and cost; API Gateway access logs; a threat model and security review; edge and abuse protections with a WAF decision; a frozen `/v1` versioning policy; Sign in with Apple; final privacy policy and terms; LGPD request handling; retention enforcement; a processor register; a breach playbook.

**Exit check:** production serves the web app; a restore and the deletion and retention paths are tested; public privacy disclosures match production with no open launch-blocking decision; monthly cost is known and within budget.

## Phase 4 — Native app and store submission

**Goal:** the app in both stores, talking to production.

**Scope:** an Expo vs Capacitor spike that closes [ADR-0007](adr/0007-mobile-app-expo-vs-capacitor.md); developer accounts and toolchain; `apps/mobile` on the shared packages and message catalogs; Sign in with Apple, push reminders, haptics and deep links; store assets and privacy declarations that match production; TestFlight and internal testing, then submission.

**Exit check:** the app is approved (or in review) on both stores, with store disclosures that match the shipped build and backend.

## Phase 5 — Review, hardening and what comes next

**Goal:** package the MVP, raise the quality bar and plan the future.

**Scope:** walk through everything built and decide whether to launch publicly; coverage thresholds, end-to-end and contract tests; AI code review agents in CI; OpenTelemetry, dashboards and alerting; updated threat model and security tests; abuse and WAF tuning; privacy verification; an AI security gate before the first AI feature.

**Post-MVP backlog:** spaced repetition with FSRS, adaptive learning, an AI tutor chat, dynamic questions, an AI-assisted content pipeline for new exams, articles from the ADRs.

**Exit check:** a written plan for v1 after the MVP, with priorities.
