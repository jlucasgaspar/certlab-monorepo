# Authentication contract and stage rollout (phase 1.4)

The integration contract of Better Auth in `apps/api` and the order in which phase 1.4 turns authentication on in stage. The phase 1.4 tickets implement and test what this page defines. It changes no code and creates no credential.

- **Status:** Proposed. The technical contract is ready for review. The product decisions in [Decisions pending approval](#decisions-pending-approval) are recommendations until the maintainer approves them; each one is marked `Pending` where it is used.
- **Scope:** stage and local development. Production follows in phase 3 and reuses the rules marked as such.
- **Baseline:** [ADR-0005](adr/0005-auth-better-auth.md) (Better Auth, PostgreSQL, Drizzle), [design.md §4.4, §4.5, §6.1, §8](design.md#45-authentication-routes-phase-14), the [Neon handoff](neon-stage-runbook.md#handoff-to-phase-14) and the [stage deploy contract](stage-api-deploy.md). The Web UI arrives in phase 1.6, so phase 1.4 has no browser client in stage.
- **Library defaults** quoted below are those of Better Auth 1.7. The ticket that adds the dependency (LAB-54) pins the version and checks every quoted default against it.

## Summary

| Topic | Contract |
|---|---|
| Handler mount | Better Auth answers under `/auth/*`, outside `/v1`. Application routes stay under `/v1` and keep `GET /health` |
| Response classes | API Gateway, the Better Auth handler and the application each own their responses. Only application responses use the shared envelope and localization |
| Cookies | Set by the API host only, host-only (no `Domain`), `Secure`, `HttpOnly`, `SameSite=Lax`, with a cookie prefix per environment |
| Origins and CORS | Stage trusts `https://stage.certlab.app` only. CORS is handled in the application, with the same allowlist as Better Auth |
| Session | Database sessions, 7 days, refreshed daily, revoked on sign-out, password reset and deletion (`Pending` for the lengths) |
| Rate limits | Better Auth limiter with database storage, keyed by the API Gateway `sourceIp`, per-route rules (`Pending` for the numbers) |
| Email | Amazon SES in sandbox mode, domain identity `stage.certlab.app` (`Pending`) |
| Credentials | SSM `SecureString` per consumer: the Lambda reads runtime values, the migration job reads only the migration URL |
| Rollout | Migrate, then deploy, then smoke. Auth routes are exposed by API Gateway routes added in LAB-64, after every gate passes |

## Common error contract (LAB-43)

LAB-43 delivers the error contract of application routes, in a separate pull request. This page relies on it and does not redefine it:

- Envelope `{ error: { code, message, details? } }`, validated by the shared Zod schema in `packages/contracts`.
- Fixed codes by status: 400 `bad_request`, 401 `unauthorized`, 403 `forbidden`, 404 `not_found`, 409 `conflict`, 413 `payload_too_large`, 422 `unprocessable`, 429 `rate_limited`, any other 4xx `request_failed`. An OpenAPI validation failure is 400 `validation_failed` with sanitized `details` (paths and validation codes only). Every 5xx is 500 `internal_error`.
- `message` follows `Accept-Language` (`en` or `pt-BR`, fallback `en`), with `Content-Language` and `Vary: Accept-Language`. `Retry-After` is kept on 429 and `WWW-Authenticate` on 401 when the handler sets them.
- A code specific to one flow (for example a confirmation that is missing on deletion) is an explicit extension of the shared code list, added and tested by the ticket of that flow.

## Route matrix

The Better Auth handler is mounted as one Hono route, `app.on(['GET', 'POST'], '/auth/*', ...)`, with `basePath: '/auth'`. It sits outside `/v1` like `GET /health`: its paths and bodies are the library's contract, not a versioned Certlab resource. The application routes keep the `/v1` rule of [design.md §4.4](design.md#44-api-style).

Better Auth exposes more endpoints than phase 1.4 needs. The handler enables only the rows below; every other library path is listed in `disabledPaths` and answers 404. A path added later is enabled only with its own rule in this matrix, a rate-limit rule and tests.

| Method and path | Owner | Session | Ticket | Purpose |
|---|---|---|---|---|
| `GET /health` | Application | — | LAB-31 | Liveness, unchanged |
| `POST /auth/sign-up/email` | Better Auth | — | LAB-54 | Create an account with email and password |
| `POST /auth/sign-in/email` | Better Auth | — | LAB-54 | Sign in with email and password |
| `GET /auth/get-session` | Better Auth | Cookie | LAB-54 | Read the current session |
| `POST /auth/sign-out` | Better Auth | Cookie | LAB-54 | Revoke the current session |
| `POST /auth/request-password-reset` | Better Auth | — | LAB-58 | Send a reset link |
| `GET /auth/reset-password/:token` | Better Auth | — | LAB-58 | Link target: checks the token and redirects to the trusted reset page |
| `POST /auth/reset-password` | Better Auth | — | LAB-58 | Set a new password with a token |
| `POST /auth/sign-in/social` | Better Auth | — | LAB-59, LAB-60 | Start Google or GitHub sign-in |
| `GET /auth/callback/:providerId` | Better Auth | — | LAB-59, LAB-60 | OAuth callback for `google` and `github` |
| `POST /auth/delete-user` | Better Auth | Cookie | LAB-61 | Delete the signed-in account |
| `GET /v1/me` | Application | Required | LAB-55 | Minimal protected route: returns the authenticated user id |

`GET /v1/me` is the proposed name of the minimal protected route of LAB-55. LAB-55 may rename it; the rule is that it is an application route under `/v1`, documented in OpenAPI.

## Response classes

Three layers can answer a request to `api.stage.certlab.app`. Evidence and smoke records always state which one answered.

| Requirement | API Gateway | Better Auth handler | Application routes |
|---|---|---|---|
| Example | Throttling 429, 404 of a path with no route, 500 or 503 on an integration failure or Lambda timeout | Wrong password, invalid token, OAuth error, session errors | `GET /health`, `GET /v1/me`, the application 404 and 500 |
| Body | API Gateway JSON (`{"message": ...}`) | Better Auth JSON (an upper-case `code` and an English `message`) | Shared envelope (LAB-43) |
| OpenAPI | Not documented | Not in the Certlab OpenAPI document. Listed in the route matrix above. The Better Auth `openAPI` plugin is not enabled in stage | Each route is in the generated OpenAPI document, with its error responses and the session requirement |
| Zod | — | Better Auth validates its own bodies | Inputs and outputs use schemas from `packages/contracts` |
| `Accept-Language` | Ignored | Ignored: messages stay in English. Clients map the Better Auth `code` to their own translation keys (Web UI, phase 1.6) | `message` in `en` or `pt-BR`, `Content-Language`, `Vary` |
| `X-Request-ID` | Absent | Present: the `requestId()` middleware runs before the mount | Present |
| Log line | None (no Lambda invocation, or none written on a timeout) | The request line of LAB-32, with route `/auth/*` and the status | The request line of LAB-32, with the route pattern, the status and, on protected routes, `userId` |

Rules for the handler boundary:

- **One exception, the 429.** The mount wrapper rewrites a Better Auth 429 into the shared envelope with code `rate_limited`, a localized message and `Retry-After` set from the library's `X-Retry-After` header, so every rate-limit response of the Lambda has one shape. Every other Better Auth response passes through unchanged. LAB-56 implements and tests this.
- **Logs.** The request line logs the route pattern `/auth/*`, never the path, because a reset path carries a token. Better Auth's own logger goes through the application logger at level `warn` or higher and never logs a body, a cookie, a token, an email address or a password. LAB-54 tests the sanitization with sentinel values.
- **User id.** On application routes behind the session check, the request line adds `userId`, the opaque Better Auth user id, as [design.md §10](design.md#10-observability) plans. It never logs the email address or the session token.
- **Unexpected errors.** An exception that escapes the handler goes to the LAB-32 path: 500 `internal_error`, with only `errorType` logged. A 500 that Better Auth builds itself passes through; LAB-54 checks that its body carries no internal detail.

## Origins, cookies and session

### Origins

| Environment | API (`baseURL`) | Trusted origins (`trustedOrigins` and CORS) |
|---|---|---|
| Local | `http://localhost:3000` | `http://localhost:<web-port>` (the Vite port chosen in phase 1.6) |
| Stage | `https://api.stage.certlab.app` | `https://stage.certlab.app` |
| Production (phase 3) | `https://api.certlab.app` | `https://certlab.app` |

- Stage never trusts a production origin or `localhost`, and production never trusts a stage origin. The hosts of [design.md §6.1](design.md#61-domain) are the same site (`certlab.app`), so `SameSite` does not separate stage from production; the origin allowlist and the cookie scope do.
- `callbackURL`, `redirectTo`, `errorCallbackURL` and `newUserCallbackURL` must match a trusted origin. The URL validation of Better Auth stays on (no `disableOriginCheck`), and so does its CSRF check (no `disableCSRFCheck`): cookie-bearing mutations need a trusted `Origin`.
- A future application mutation that uses the session cookie checks `Origin` against the same list before its handler runs (LAB-55 provides the check for application routes).

### CORS

- The application answers CORS, with Hono's `cors` middleware on `/auth/*` and `/v1/*`: the origin list above, `credentials: true`, methods `GET`, `POST` and `OPTIONS`, and the headers `Content-Type` and `Accept-Language`. The HTTP API has no `cors_configuration`, so one layer owns CORS and tests cover it.
- A request from an origin outside the list gets no `Access-Control-Allow-Origin` header, and a mutation from it is rejected by the origin check. LAB-54 tests one allowed and one disallowed origin.

### Cookies

| Attribute | Value | Why |
|---|---|---|
| Set by | `api.stage.certlab.app` only | The session belongs to the API host |
| `Domain` | None (host-only, `crossSubDomainCookies` disabled) | The browser sends the cookie only to the host that set it, so production cookies never reach stage hosts and stage cookies never reach production hosts |
| `Secure` | Always in stage and production (`useSecureCookies: true`) | Better Auth adds `Secure` by default only when `NODE_ENV` is `production`, which the Lambda does not set |
| `HttpOnly` | Yes | The Web UI never reads the token |
| `SameSite` | `Lax` | The Web UI and the API are the same site. `Lax` keeps the OAuth state cookie on the top-level callback, which `Strict` would drop |
| Prefix | `cookiePrefix` `certlab-stage` in stage, `certlab` in production, `certlab-local` locally. Better Auth adds `__Secure-` when cookies are secure | Names never collide between environments |
| Secret | One `BETTER_AUTH_SECRET` per environment | A cookie from one environment never validates in another |

Production (phase 3) also evaluates the `__Host-` prefix, which forbids a `Domain` attribute and blocks cookie tossing from subdomains.

### Who receives the cookie

1. A client calls `POST /auth/sign-in/email` (or completes an OAuth callback) on `api.stage.certlab.app`.
2. The API sets the session cookie, host-only, on `api.stage.certlab.app`.
3. The Web UI on `stage.certlab.app` (phase 1.6) calls the API with `credentials: 'include'`. The browser attaches the cookie because the request goes to the API host and both hosts are the same site. The Web UI never sees the cookie value.
4. Phase 1.4 has no browser client in stage. The smoke of LAB-64 keeps the cookie in a cookie jar and sends `Origin: https://stage.certlab.app` on mutations.

### Session lifecycle

| Event | Behavior |
|---|---|
| Sign-up or sign-in | Creates a database session row and sets the cookie. Email verification is not required (`Pending`, decision D3) |
| Use | `expiresIn` 7 days, refreshed once a day of use (`updateAge` 1 day), so an active session slides (`Pending`, decision D4). `cookieCache` stays off, so a revoked session fails on the next request |
| Sign-out | Deletes the session row and clears the cookie |
| Password reset | Revokes every session of the user (`revokeSessionsOnPasswordReset: true`) |
| Account deletion | Deletes every session with the user |
| Sensitive action | Deletion needs the password, or a fresh session (signed in within `freshAge`, 1 day) for an account without a password |
| Expiry | An expired, revoked or unknown session is treated as no session: 401 `unauthorized` on application routes (LAB-55) |

## Configuration per environment

Non-secret values are Lambda environment variables declared in Terraform. Secrets live in SSM Parameter Store as `SecureString` and the Lambda reads them at cold start; they never go to Lambda environment variables, GitHub secrets, Git or logs. Parameter names below are the contract; the values are created by the maintainer.

| Setting | Local | Stage | Source in stage |
|---|---|---|---|
| Base URL and base path | `http://localhost:3000`, `/auth` | `https://api.stage.certlab.app`, `/auth` | Terraform environment variable |
| Trusted origins | `http://localhost:<web-port>` | `https://stage.certlab.app` | Terraform environment variable |
| Cookie prefix, secure cookies | `certlab-local`, off on `http://localhost` | `certlab-stage`, on | Terraform environment variable |
| Rate limiting | On in the tests that cover it | On, database storage | Code (never `NODE_ENV`) |
| Auth secret | Git-ignored local file | `/certlab/stage/auth/secret` | SSM |
| Google client ID and secret | Optional local OAuth app | `/certlab/stage/auth/google-client-id`, `/certlab/stage/auth/google-client-secret` | SSM |
| GitHub client ID and secret | Optional local OAuth app | `/certlab/stage/auth/github-client-id`, `/certlab/stage/auth/github-client-secret` | SSM |
| Database | Disposable PostgreSQL 18 | `/certlab/stage/database/runtime-url` | SSM ([Neon handoff](neon-stage-runbook.md#handoff-to-phase-14)) |
| Email transport | Test transport that keeps messages in memory | SES, sender `no-reply@stage.certlab.app` (`Pending`, decision D7) | Terraform environment variable for the sender |

Tests never use stage values. A missing or empty required setting stops the Lambda at cold start with a log line that names the setting, never its value.

## Password reset

1. `POST /auth/request-password-reset` takes the email and a `redirectTo` on a trusted origin. It always answers `200` with the same body, whether the account exists or not.
2. For a known account with a password, the API emails a link to `https://api.stage.certlab.app/auth/reset-password/<token>?callbackURL=<redirectTo>`. The token is single use and expires after 1 hour (`Pending`, decision D5).
3. Opening the link checks the token and redirects to `redirectTo` with the token, or with an error when it is invalid or expired. In stage the reset page is `https://stage.certlab.app/reset-password`, which the Web UI builds in phase 1.6. Until then, the smoke reads the token from the redirect and calls step 4 directly.
4. `POST /auth/reset-password` takes the token and the new password. On success, the old password stops working and every session of the user is revoked. A used, expired or unknown token is rejected.
5. The link and the token never appear in logs, in the CI output or in tickets. Stage sends resets only to approved test recipients.

The route rate limits below apply to steps 1 and 4. LAB-58 tests every case.

## Account deletion

- `POST /auth/delete-user` with a valid session deletes the account immediately (`Pending`, decision D6). Confirmation: the current password for an account with one, or a fresh session for an account that only uses OAuth. No email confirmation step in phase 1.4.
- It deletes the auth records of the user: the `user` row, its `account` rows (password and OAuth links), its `session` rows and its pending `verification` rows. Other accounts are untouched.
- A request without a session, without the confirmation or with a wrong password fails, and the account stays.
- Data outside the auth tables (learning data, backups, logs) is out of scope and goes to the privacy handoff: phase 1.5 defines retention and deletion across data classes, and phase 3 covers backups and production. LAB-61 records the handoff.

## Rate limits

### Layers

| Layer | Scope | Response |
|---|---|---|
| API Gateway stage throttling | Every route, 5 requests/s, burst 10 (unchanged, [stage-api-deploy.md](stage-api-deploy.md#logs-throttling-and-routes)) | API Gateway 429, no request ID, no log line |
| Better Auth limiter | The `/auth/*` routes, per rule below | 429 rewritten to the envelope (`rate_limited`, `Retry-After`) |
| Application limiter | Application routes, when one needs a rule | 429 `rate_limited`, through the LAB-43 helper |

### Policy (`Pending`, decision D8)

Each rule counts requests per client IP and route, in a fixed window.

| Route | Limit | Window |
|---|---|---|
| `POST /auth/sign-in/email` | 5 | 60 s |
| `POST /auth/sign-up/email` | 5 | 10 min |
| `POST /auth/request-password-reset` | 3 | 15 min |
| `POST /auth/reset-password` | 5 | 15 min |
| `POST /auth/delete-user` | 3 | 10 min |
| `POST /auth/sign-in/social`, `GET /auth/callback/:providerId` | 10 | 60 s |
| Any other enabled `/auth/*` route | 100 | 10 s (the library default) |

- **Enabled explicitly.** Better Auth turns its limiter on only when `NODE_ENV` is `production`. The configuration sets `rateLimit.enabled: true`, so stage does not depend on that variable.
- **Shared counter.** `rateLimit.storage: 'database'`, in the same PostgreSQL. Lambda instances and cold starts share the counter, which the default in-memory storage would reset. LAB-51 adds the `rateLimit` table to the auth schema.
- **Key source.** The key is the client IP that API Gateway saw, `requestContext.http.sourceIp` of the payload 2.0 event. The Lambda entry point removes any incoming value of an internal header (`x-certlab-client-ip`) and sets it from `sourceIp`; Better Auth reads only that header (`advanced.ipAddress.ipAddressHeaders`). `X-Forwarded-For` and any other client header are never trusted. The local Node server sets the same header from the socket address. Nothing sits in front of API Gateway in stage; a proxy added later (for example CloudFront) needs a new decision here.
- **IPv6.** Addresses are grouped by `/64`, the library default.
- **Failure criteria.** The limiter fails closed. When the trusted IP is missing, or the counter cannot be read or written, the auth request answers 500 `internal_error` and logs only `errorType`. Auth needs the same database, so failing open would not keep the route working.
- **Logs.** A rejected request logs its line with status 429. The key (the IP) and the email are never logged.
- **Per account.** Phase 1.4 limits per IP only. Per-account limits and lockout belong to the hardening before public production ([design.md §8](design.md#8-security-baseline)).

LAB-56 owns the tests: below the limit passes, above it is rejected, keys are isolated, and a new process or a second instance does not reset a shared counter.

## Email transport (`Pending`, decision D7)

- Amazon SES in `us-east-1`, in the stage account, in sandbox mode: SES delivers only to verified recipients, which is what stage needs, and no production access request is made in phase 1.4.
- Identity: the domain `stage.certlab.app`, verified with Easy DKIM. The maintainer creates the DKIM CNAMEs (and, with a custom MAIL FROM domain, its MX and SPF records) by hand on Cloudflare, DNS only, as [design.md §6.1](design.md#61-domain) records.
- Sender `no-reply@stage.certlab.app`. Recipients: test addresses verified by the maintainer, never written in the repository or in tickets.
- The Lambda sends through the SES API. Its execution role gets `ses:SendEmail` on the identity ARN only, with a condition on the sender address.
- Tests use a transport that keeps messages in memory and assert that no message, recipient or credential reaches the logs. LAB-57 owns the transport and the runbook.

## Credentials per consumer

| Consumer | Reads | Never reads |
|---|---|---|
| Stage Lambda (execution role `stage-certlab-api`) | `/certlab/stage/database/runtime-url` and `/certlab/stage/auth/*` (`ssm:GetParameter` on those ARNs; the AWS managed key `aws/ssm` decrypts them) and `ses:SendEmail` on the stage identity | `migration-url` |
| Migration step in CI (OIDC role, Environment `stage`) | `/certlab/stage/database/migration-url` | `runtime-url`, `/certlab/stage/auth/*` |
| Agents | Nothing secret. AWS reads with the `certlab-stage-read` profile only; database reads through `certlab_readonly` (separate ticket) | Every value above |

- Database roles follow the [Neon handoff](neon-stage-runbook.md#handoff-to-phase-14): `certlab_app` on the pooled endpoint for the runtime, `certlab_migrator` on the direct endpoint for migrations. LAB-52 versions the grants and the IAM policies.
- Google and GitHub each get a stage OAuth app with the callback `https://api.stage.certlab.app/auth/callback/google` or `.../callback/github`. Production gets its own apps in phase 3.
- The execution role is console managed ([stage-api-deploy.md](stage-api-deploy.md#execution-role-and-bootstrap)): every new permission goes first through a reviewed pull request, then the maintainer applies it in the console, then CI applies the rest. The same order holds for widening the CI role ([github-oidc-runbook.md](github-oidc-runbook.md)).

## Rollout in stage

### Order of a deploy

Every merge to `main` runs `Stage Terraform` one at a time (concurrency group `stage-terraform`). Once LAB-53 adds the migration step, a deploy runs in this order:

1. **Build** the Lambda package of the commit.
2. **Migrate.** Apply the versioned SQL with the migrator credential. A failed migration stops the run: nothing is applied and the smoke does not run. A migration that is already applied is a no-op.
3. **Plan, guard, apply.** The existing guard and tip-of-`main` check stay as they are.
4. **Smoke.** `GET /health` as today; LAB-64 adds the auth smoke.

Migrations are additive (expand first, contract in a later release), because the running Lambda keeps the previous code until the apply ends, and a failed apply leaves it on the new schema.

### Exposure point

Stage keeps a single API Gateway route, `GET /health`, until LAB-64. Code for auth can merge and deploy before that and stays unreachable: API Gateway answers 404 for `/auth/*` and `/v1/*` without invoking the Lambda. LAB-64 exposes the routes with one pull request that adds the API Gateway routes (`ANY /auth/{proxy+}` and `GET /v1/me`) and the matching Lambda permissions, each limited to its route by `source_arn`.

### What blocks exposure

LAB-64 opens the routes only when all of these hold, each with evidence in its ticket:

- [ ] The decisions in [Decisions pending approval](#decisions-pending-approval) are approved and this page reflects them.
- [ ] A versioned migration was applied by the pipeline, not by hand (LAB-51, LAB-53).
- [ ] `certlab_app` and `certlab_migrator` exist with their grants, each consumer reads only its parameter, and the owner credentials are replaced (LAB-52).
- [ ] Sign-up, sign-in, session, sign-out, cookie attributes and CORS pass their tests (LAB-54); protected routes reject missing, invalid, expired and revoked sessions (LAB-55); the rate limits pass with a shared counter (LAB-56).
- [ ] The SES identity is verified and a controlled send reached a test recipient (LAB-57), before the reset flow is smoked (LAB-58).
- [ ] The Google and GitHub stage apps exist with the stage callbacks (LAB-59, LAB-60); deletion passes its tests (LAB-61).
- [ ] The stage error alarms deliver to the private destination (LAB-50).
- [ ] Only the maintainer's test accounts are used. Inviting anyone else waits for the stage privacy notice of phase 1.5.

### Maintainer steps

Before the tickets that need them:

1. Approve or change the decisions below (this ticket).
2. Create the Neon roles and the two database parameters, verify them, then replace the owner credentials (LAB-52).
3. Generate the auth secret and store it as `/certlab/stage/auth/secret` (LAB-54).
4. Create the SES domain identity, add its DKIM records on Cloudflare, verify the test recipients (LAB-57).
5. Register the Google and GitHub stage OAuth apps with the callbacks above and store their IDs and secrets in SSM (LAB-59, LAB-60).
6. Apply in the console each reviewed widening of the execution role (SSM reads, SES send) and of the CI role (migration parameter), before the merge whose plan needs it.

During and after the exposure (LAB-64):

7. Review and merge the exposure pull request, then confirm that its push run applied and passed the smoke.
8. Run the auth smoke with test accounts and record sanitized evidence: which layer answered each check, request IDs, never tokens, cookies, links or addresses.

### Roll back

- **Code.** Revert the merge on `main` through a pull request; the push run deploys the previous code. Additive migrations stay.
- **Exposure.** The fast path is the code revert: the routes stay in API Gateway, and the previous code answers them with the application 404. Removing the routes themselves is a delete, which the plan guard blocks. The pull request that removes them from the code fails at `Plan guard` after its merge, the maintainer deletes the routes and their Lambda permissions in the console, and a dispatch without apply confirms a plan with no change, following steps 1 to 4 of [Delete and recreate a resource](stage-api-deploy.md#delete-and-recreate-a-resource).
- **Credentials.** A leaked secret is rotated in SSM; a rotated auth secret signs every user out.

## Decisions pending approval

Each decision changes the acceptance of at least one ticket. The recommendation is what this page already assumes.

| ID | Decision | Recommendation | Affects |
|---|---|---|---|
| D1 | OAuth providers in phase 1.4 | Google and GitHub, as ADR-0005 and the roadmap state. Sign in with Apple stays in phase 3 | LAB-59, LAB-60 |
| D2 | Linking an OAuth sign-in to an existing account with the same email | Link automatically only when the provider reports the email as verified; otherwise reject with an error that the client can show | LAB-59, LAB-60 |
| D3 | Email verification before sign-in | Not required in phase 1.4 (stage has only test accounts). Revisit before public production | LAB-54, LAB-57 |
| D4 | Session length | 7 days, refreshed once a day of use, no cookie cache | LAB-54, LAB-55 |
| D5 | Reset token lifetime and sessions after a reset | 1 hour, single use; a reset revokes every session | LAB-58 |
| D6 | Deletion: immediate or with a grace period, and the confirmation | Immediate deletion of the auth records, confirmed by password or a fresh session; no email confirmation in phase 1.4 | LAB-61 |
| D7 | Email transport, identity and sender | SES in sandbox, domain `stage.certlab.app`, sender `no-reply@stage.certlab.app` | LAB-57, LAB-58 |
| D8 | Rate-limit numbers | The table in [Policy](#policy-pending-decision-d8) | LAB-56 |
| D9 | Trusted origins in stage | `https://stage.certlab.app` only; local Web UI development talks to the local API, never to stage | LAB-54 |

Technical choices on this page that are not product decisions, and are reviewed with the code: the `/auth` mount outside `/v1`, CORS in the application, the 429 rewrite, database storage for the limiter, the `sourceIp` key and the fail-closed rule.

## Ticket map

| Ticket | What it takes from this page |
|---|---|
| LAB-43 | The common error contract (delivered separately) |
| LAB-50 | Alarms that gate the exposure |
| LAB-51 | Tables for users, accounts, sessions, verifications and the rate limit |
| LAB-52 | Roles, grants and parameters per consumer |
| LAB-53 | Migrate before the apply, fail closed, serialized runs |
| LAB-54 | Mount, cookies, origins, CORS, session lifecycle, log sanitization |
| LAB-55 | Session check, 401 and 403, `userId` in the log line, `GET /v1/me` |
| LAB-56 | Rate-limit policy, key source, storage, 429 shape |
| LAB-57, LAB-58 | Email transport, reset flow |
| LAB-59, LAB-60 | OAuth apps, callbacks, linking policy |
| LAB-61 | Deletion confirmation and scope, privacy handoff |
| LAB-64 | Exposure point, gates, smoke, rollback |
