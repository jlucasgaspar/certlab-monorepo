# Certlab — System Design

How Certlab is built: the pieces, where they run and the rules every change follows. The reasoning behind each choice is in the [ADRs](adr/CONTEXT.md); the product is in [vision.md](vision.md), the plan in [roadmap.md](roadmap.md), and setup in the root [README](../README.md).

## 1. Context

Certlab is a gamified, mobile-first learning platform for technical certifications ("Duolingo for certs"). The first exam built end to end is **AWS Cloud Practitioner (CLF-C02)**.

Two facts shape the architecture:

1. **Three surfaces, one product.** Desktop web, mobile web (PWA) and, in phase 4, a native app. The mobile layout is the source of truth; desktop adapts it.
2. **AI-first development.** AI agents write tickets and pull requests, and the maintainer reviews every one. Quality is enforced by tooling from the first commit ([ADR-0008](adr/0008-ai-first-guardrails.md)).

Guiding constraint: **start simple, keep stage near zero cost, keep every choice reversible.**

## 2. Architecture overview

```text
                     ┌────────────────────────────┐
  Browser (desktop,  │  CloudFront + S3           │  static SPA (apps/web)
  mobile web / PWA) ─┤  [stage.]certlab.app        │
                     └────────────────────────────┘
                                  │ HTTPS (JSON, cookies)
  Native app ─────────────────────┤ HTTPS (JSON, bearer token)
  (apps/mobile, phase 4)          ▼
                     ┌────────────────────────────┐
                     │  API  (apps/api, Hono)     │  api.[stage.]certlab.app
                     │  stage: Lambda + HTTP API  │
                     │  prod:  decided in phase 3 │
                     └────────────────────────────┘
                                  │ SQL
                     ┌────────────────────────────┐
                     │  PostgreSQL                │
                     │  stage: Neon (free)        │
                     │  prod:  RDS (phase 3)      │
                     └────────────────────────────┘
```

`[stage.]` marks the stage host; hosts per phase are in [§6.1](#61-domain).

| Piece | Choice | Why |
|---|---|---|
| Web | Static SPA, no server rendering | [ADR-0004](adr/0004-web-vite-react-spa.md) |
| API | Modular monolith in TypeScript with Hono, runtime-agnostic (Lambda in stage, any Node server later) | [ADR-0003](adr/0003-backend-typescript-hono.md) |
| Database | One PostgreSQL (JSONB for question payloads, `pgvector` later) | [ADR-0006](adr/0006-infrastructure-aws-terraform.md) |

## 3. Repository layout

One monorepo with pnpm workspaces and Turborepo ([ADR-0002](adr/0002-monorepo.md)). Today it has `apps/api`, `apps/web` and `packages/{config,contracts,core,tokens}`; `apps/mobile`, `packages/i18n`, `packages/ui-web` and `content/` arrive with the phase that needs them.

| Folder | Holds |
|---|---|
| `apps/api` | Hono API (auth now; catalog, practice, progress and review in phase 2) |
| `apps/web` | Vite + React SPA (desktop and mobile web / PWA) |
| `packages/contracts` | Zod schemas: API requests and responses, the question kinds |
| `packages/core` | Pure domain logic shared by clients (lab session queue, retry rules) |
| `packages/tokens` | Design tokens as TypeScript and CSS |
| `packages/config` | Shared tsconfig, ESLint and Vitest presets |
| `infra/` | Terraform: `bootstrap/stage`, `envs/stage`, `modules` |
| `docs/` | This page, the runbooks and the ADRs |

**Dependency rule:** `apps/*` may depend on `packages/*`, never the reverse. `contracts`, `core` and `i18n` depend on no React, Hono or platform API, so the API, the web and the native app all use them.

## 4. Backend

### 4.1 Stack

| Concern | Choice |
|---|---|
| Language | TypeScript (strict) on Node.js LTS |
| HTTP framework | Hono (adapters for AWS Lambda and Node server) |
| Validation and contracts | Zod, shared via `packages/contracts`; OpenAPI generated from the routes |
| ORM and migrations | Drizzle ORM + drizzle-kit (SQL migrations in Git) |
| Auth | Better Auth ([ADR-0005](adr/0005-auth-better-auth.md), [auth-contract.md](auth-contract.md)) |
| Logging | pino, structured JSON to stdout |
| Tests | Vitest (unit, and integration against a real PostgreSQL) |

### 4.2 Modules

Each module owns its routes, service logic and tables. Modules talk through service interfaces, never through each other's tables.

| Module | Responsibility |
|---|---|
| `auth` | Sign up, sign in, OAuth, sessions, password reset, account deletion |
| `catalog` | Providers, exams, chapters, labs, questions (read-mostly, seeded from `content/`) |
| `practice` | Lab sessions, serving questions, **validating answers on the server**, explanations |
| `progress` | XP, streaks, lab completion, levels |
| `review` | Errata (missed questions) and Retest |

The client never receives the correct answer before it submits, so scoring stays honest and in one place.

### 4.3 Data model (draft)

```text
user ─┬─< account / session            (Better Auth tables)
      ├─< user_exam                    (exams the user is studying, current exam)
      ├─< lab_session ─< answer_attempt
      ├─< review_item                  (errata: question, misses, state, due_at)
      ├─< xp_event
      └── streak                       (current, longest, last_active_date, timezone)

provider ─< exam ─< chapter ─< lab ─< question
question: id, lab_id, kind, prompt, payload (jsonb), answer (jsonb), explanation, version
```

- `question.kind` is one of `multiple_choice`, `choose_two`, `sequence`, `match_pairs`, `complete_code`, `exam_scenario`, `diagram`. A Zod discriminated union in `packages/contracts` defines `payload` and `answer` per kind.
- **`answer_attempt` is an append-only event log** (user, question, question version, answer, correct, time spent, timestamp), recorded from the first lab ([ADR-0009](adr/0009-content-as-code-and-answer-events.md)).
- **Indexes are query-driven.** Keys and unique constraints enforce correctness; every other index serves a documented filter, join, ordering or foreign-key access pattern.

### 4.4 API style

- REST + JSON under `/v1`. Once the native app ships, a breaking change needs a new version.
- Errors use one shape: `{ error: { code, message, details? } }`. `code` is stable and language independent; `message` follows `Accept-Language` (`en` or `pt-BR`, fallback `en`), and `Content-Language` states the language delivered.
- Every request gets a request id, propagated to logs.
- Every route is defined with Zod schemas from `packages/contracts`, and the OpenAPI document is generated from them ([API guide](api.md#openapi-and-swagger-ui)).

### 4.5 Authentication routes (phase 1.4)

The full contract (route matrix, cookies, sessions, rate limits, credentials and the stage rollout) is in [auth-contract.md](auth-contract.md).

- Each route the API controls is in the OpenAPI document and validates its inputs with Zod.
- Auth and rate-limit errors produced by the application use the shared envelope, localized in `en` and `pt-BR`. Responses from API Gateway or the Better Auth handler are described in the contract.
- `https://stage.certlab.app` and `https://api.stage.certlab.app` are the same site. CORS and cookies are set for those origins, and production cookies never reach the stage hosts ([§6.1](#61-domain)).

## 5. Frontend

### 5.1 Web (`apps/web`)

- Vite + React + TypeScript, TanStack Router, TanStack Query for server state.
- PWA: installable, app icon and splash, offline shell.
- Two layout shells over the same screens: below `1024px` the mobile layout (bottom tab bar, pinned CTA bar); from `1024px` the desktop layout (left sidebar, right rail, centered focus column).
- **Localization:** English (`en`, source and fallback) and Brazilian Portuguese (`pt-BR`).
  - All interface copy uses translation keys and message catalogs; no hard-coded copy.
  - The initial locale follows the browser or device; the user's manual choice is saved locally, and synced to the profile once profiles exist.
  - Certification content may stay in its source language until content localization is specified.

### 5.2 Native app (`apps/mobile`, phase 4)

Expo or Capacitor, pending [ADR-0007](adr/0007-mobile-app-expo-vs-capacitor.md). It reuses `contracts`, `core`, `tokens` and the same message catalogs. Known store requirements: Sign in with Apple, in-app account deletion, a privacy policy and a stable versioned API.

### 5.3 Design system

The versioned source of truth is `packages/tokens` (and `packages/ui-web` when it arrives). Non-negotiables: 2px ink borders on everything tappable, one accent (Blue 500 `#2D5BFF`), Bricolage Grotesque 800 at 75% width in caps for headlines, lab/science voice, no emoji, no cloud-vendor logos.

## 6. Environments and infrastructure

See [ADR-0006](adr/0006-infrastructure-aws-terraform.md) and [stage-bootstrap.md](stage-bootstrap.md).

| | Stage | Prod (phase 3) |
|---|---|---|
| Purpose | Everything lands here first | Real users |
| Web | S3 + CloudFront | S3 + CloudFront |
| API | Lambda + API Gateway HTTP API | Decided in phase 3 (Lambda, EC2 or Fargate) |
| Database | Neon free tier, PostgreSQL 18, `aws-us-east-1` | RDS PostgreSQL, single-AZ, small Graviton instance |
| Secrets | SSM Parameter Store | SSM Parameter Store |
| Cost target | ~$0/month | As low as reasonable; every addition justified |

- **Terraform** for everything in AWS, with remote state in S3 and a native lock file. AWS region `us-east-1`.
- **CI deploys** through GitHub Actions with **OIDC**, limited to the GitHub Environment `stage`. No long-lived AWS keys; pull requests and forks get no AWS credentials.
- **Accounts:** an AWS Organization whose management account runs no workloads, an OU `Workloads` and the member account `certlab-stage` (`certlab-prod` in phase 3). Humans use IAM Identity Center with temporary, MFA-protected sessions. Governance is created by hand, workloads by Terraform ([aws-organization-runbook.md](aws-organization-runbook.md)).
- **AWS Budgets** alerts from day one.
- **Cost traps we avoid:** NAT Gateway, ALB, unneeded public IPv4 addresses, Multi-AZ databases, Secrets Manager where Parameter Store suffices.

### 6.1 Domain

- **Registration and DNS:** `certlab.app` is registered at, and all its DNS stays on, Cloudflare. There is no Route 53 hosted zone. The maintainer creates records by hand, DNS only (not proxied); CI manages only the AWS side and has no Cloudflare credentials.
- **HTTPS:** `.app` is on the HSTS preload list, so every web host uses HTTPS.
- **Email:** stage sends through Resend from the domain `stage.certlab.app`. The records that Resend asks for (DKIM, and the MX and SPF records of its return-path subdomain) are created by hand on Cloudflare.

| Host | Use | Phase |
|---|---|---|
| `api.stage.certlab.app` | Stage API, the custom domain of the HTTP API | 1.3 |
| `stage.certlab.app` | Stage Web UI | 1.6 |
| `api.certlab.app` | Production API | 3 (reserved) |
| `certlab.app` | Production Web UI | 3 (reserved) |

The Web UI answers on the environment's own name, with no `app.` prefix, and the API is `api.` under it. Both hosts share the registrable domain `certlab.app`, so they are the same site for cookies. Because the stage hosts sit under the production apex, auth cookies are host-only (no `Domain` attribute), which keeps production cookies off the stage hosts.

## 7. Quality and guardrails

Most code is written by AI agents, so these hold from phase 1 ([ADR-0008](adr/0008-ai-first-guardrails.md)):

| Where | What runs |
|---|---|
| Local, lefthook ([git-hooks.md](git-hooks.md)) | pre-commit: format, lint and gitleaks on staged files · commit-msg: commitlint · pre-push: typecheck and affected unit tests |
| CI on every pull request ([ci.md](ci.md)) | Frozen-lockfile install, lint, typecheck, unit and integration tests, build, migration check, secret scan, dependency audit |
| `main` ([repository-security.md](repository-security.md)) | Pull request, green CI and Code Owner approval required, no bypass, no force push, merge commits only |

- Every pull request links its Linear ticket and states what was tested and its risk.
- Renovate updates dependencies; Dependabot only raises security alerts and updates.
- `AGENTS.md` at the root tells agents the conventions, commands and limits.
- **Code:** TypeScript strict, type-aware ESLint (for example, no floating promises), Prettier, no `any` without a comment. Code, identifiers and commits in English.

## 8. Security baseline

From phase 1:

- HTTPS only; `Secure`, `HttpOnly`, `SameSite` cookies for the web session; bearer tokens for the native app.
- Better Auth handles passwords and reset tokens; auth and public endpoints have route-specific rate limits.
- All input is validated with Zod at the API edge, including size and complexity bounds. SQL is parameterized through Drizzle; dynamic raw SQL never holds user-controlled fragments.
- Authorization is enforced on the server for every resource and action; a client-supplied identifier never establishes ownership. Tests cover cross-user access and mass assignment.
- No raw HTML rendering unless a reviewed feature sanitizes it; rendered Markdown or code allows no active content. CloudFront sets a restrictive Content Security Policy and the other browser security headers.
- CORS only for known origins. Cookie-authenticated mutations have explicit CSRF protection; `SameSite` is defense in depth.
- Request-body limits, timeouts and bounded work per request.
- Least-privilege IAM per Lambda or service; secrets only in Parameter Store, never in the repository or CI logs.
- Logs exclude passwords, tokens, authorization headers and personal data without an operational purpose.
- Account deletion deletes or irreversibly anonymizes personal data, with only explicit, narrow retention exceptions.

Before public production (phase 3) and again in phase 5: a threat model, edge and abuse protections with a recorded WAF decision, per-user limits, scanning and security reviews of auth, recovery, authorization and deletion ([roadmap.md](roadmap.md)). Prompt injection becomes a release gate for the first AI feature; the MVP sends no user content to an LLM.

## 9. Data privacy and lifecycle

Privacy is an engineering constraint from the first stored account. LGPD legal bases, retention durations, controller details, vendor terms and transfer safeguards need a documented product and legal decision before public launch; tickets never invent them.

From phase 1:

- A versioned inventory of personal data (auth, profiles, learning events, logs, cookies, SDKs), each class with purpose, sensitivity, access, recipients, proposed legal basis, retention and deletion behavior.
- Data minimization: a possible future use does not justify keeping raw learning history forever.
- A retention schedule enforced by expiry, scheduled deletion or anonymization, covering sessions, reset tokens, `answer_attempt`, logs, caches, exports and backups.
- Account deletion covers primary and derived records; backup copies expire within the documented window and are never restored as active data.
- Only strictly necessary cookies and storage. Optional tracking needs an updated inventory and, where required, prior consent.
- Privacy notices use the product locales and are reachable from sign-up and settings.

Before public production and store submission, policy text, product behavior, vendor contracts and store declarations must agree, with a data-subject request process and a breach playbook ([roadmap.md](roadmap.md)).

## 10. Observability

| Phase | What exists |
|---|---|
| 1.3 (delivered) | pino JSON logs with request id, route, latency and status; CloudWatch Logs with 7-day retention in stage; throttling on the HTTP API stage |
| 1.4 | `userId` in the log line of authenticated routes; CloudWatch error alarms for the stage API, with no notification ([stage-api-deploy.md](stage-api-deploy.md#error-alarms)) |
| 3 | API Gateway access logs and the production alarms. Stage keeps no access logs |
| 5 | OpenTelemetry traces and metrics, dashboards, alerting, frontend error tracking |

## 11. Learning engine

MVP (phase 2), deterministic rules:

- A wrong answer re-queues the question at the end of the current lab.
- Every miss creates or updates a `review_item` in the Errata; the user can run a Retest of missed questions.
- XP per correct answer and per completed lab; daily streak in the user's timezone.

Post-MVP: spaced repetition with FSRS over `answer_attempt`, and adaptive learning (weak chapters first, difficulty tuned to performance).

## 12. After the MVP

AI in the product (a tutor chat about a mistake, dynamic questions, AI-assisted authoring) stays out of the MVP. The MVP keeps it possible: an answer event log, versioned questions, an explanation per question and a PostgreSQL that can run `pgvector`. Each AI feature gets its own ADR with data flows, retention, human oversight and prompt-injection controls. Open questions live in the ADRs and the roadmap phases that own them.
