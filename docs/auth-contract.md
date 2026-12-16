# Authentication contract and stage rollout (phase 1.4)

The integration contract of Better Auth in `apps/api` and the order in which phase 1.4 turns authentication on in stage. The phase 1.4 tickets implement and test what this page defines.

- **Status:** Accepted. The maintainer approved the product decisions on 2026-12-16, in LAB-49; they are listed in [Approved decisions](#approved-decisions) and referenced by ID (D1 to D9) where they apply. The technical rules are reviewed again with the code of the ticket that implements each one.
- **Scope:** stage and local development. Production follows in phase 3 and reuses the rules marked as such.
- **Baseline:** [ADR-0005](adr/0005-auth-better-auth.md) (Better Auth, PostgreSQL, Drizzle), [design.md §4.4, §4.5, §6.1, §8](design.md#45-authentication-routes-phase-14), the [Neon handoff](neon-stage-runbook.md#handoff-to-phase-14) and the [stage deploy contract](stage-api-deploy.md). The Web UI arrives in phase 1.6, so phase 1.4 has no browser client in stage.
- **Library defaults** quoted below are those of Better Auth 1.7. The ticket that adds the dependency (LAB-54) pins the version and checks every quoted default against it.

## Summary

| Topic | Contract |
|---|---|
| Handler mount | Better Auth answers under `/auth/*`, outside `/v1`, only for the methods and paths of the route matrix (explicit allowlist). Application routes stay under `/v1` and keep `GET /health` |
| Response classes | API Gateway, the Better Auth handler and the application each own their responses. Only application responses use the shared envelope and localization |
| Cookies | Set by the API host only, host-only (no `Domain`), `Secure`, `HttpOnly`, `SameSite=Lax`, with a cookie prefix per environment |
| Origins and CORS | Stage trusts `https://stage.certlab.app` only. CORS is handled in the application, with the same allowlist as Better Auth |
| Session | Database sessions, 7 days, refreshed daily, revoked on sign-out, password reset and deletion (D4, D5) |
| Rate limits | Better Auth limiter with a custom database storage keyed by the API Gateway `sourceIp` and the route pattern, never the concrete path; requests without a valid IP are rejected before the handler; per-route rules (D8) |
| Email | Amazon SES in sandbox mode, domain identity `stage.certlab.app` (D7) |
| Admission | Stage accepts new accounts only for allowlisted testers, enforced on the server for email sign-up and OAuth (D3). OAuth never links to an existing account automatically (D2) |
| Deletion | Immediate, with explicit confirmation and the current password, or a new sign-in with the OAuth provider for an OAuth-only account (D6) |
| Credentials | SSM `SecureString` per consumer: the Lambda reads runtime values, the migration job reads only the migration URL |
| Rollout | Plan, guard and tip check, then migrate, apply and smoke, only on a run that applies. Auth routes are exposed by API Gateway routes added in LAB-64, after every gate passes |

## Common error contract (LAB-43)

LAB-43 delivers the error contract of application routes, in a separate pull request. This page relies on it and does not redefine it:

- Envelope `{ error: { code, message, details? } }`, validated by the shared Zod schema in `packages/contracts`.
- Fixed codes by status: 400 `bad_request`, 401 `unauthorized`, 403 `forbidden`, 404 `not_found`, 409 `conflict`, 413 `payload_too_large`, 422 `unprocessable`, 429 `rate_limited`, any other 4xx `request_failed`. An OpenAPI validation failure is 400 `validation_failed` with sanitized `details` (paths and validation codes only). Every 5xx is 500 `internal_error`.
- `message` follows `Accept-Language` (`en` or `pt-BR`, fallback `en`), with `Content-Language` and `Vary: Accept-Language`. `Retry-After` is kept on 429 and `WWW-Authenticate` on 401 when the handler sets them.
- A code specific to one application flow (for example a protected route that needs more than `unauthorized` or `forbidden`) is an explicit extension of the shared code list, added and tested by the ticket of that flow.

## Route matrix

The Better Auth handler is mounted under `/auth/*`, with `basePath: '/auth'`. It sits outside `/v1` like `GET /health`: its paths and bodies are the library's contract, not a versioned Certlab resource. The application routes keep the `/v1` rule of [design.md §4.4](design.md#44-api-style).

Better Auth exposes more endpoints than phase 1.4 needs. The mount is an explicit allowlist: the Hono wrapper matches the method and the route pattern of each Better Auth row below and calls the handler only for those. Any other method or path under `/auth/*` answers the application 404 (`not_found`) without reaching Better Auth, so a library upgrade that adds endpoints opens none. `disabledPaths` also lists the known unused library paths, as a second layer. CORS preflight (`OPTIONS`) is answered by the CORS middleware before the allowlist. A path added later is enabled only with its own row in this matrix, a rate-limit rule and tests. LAB-54 tests that an unlisted library path (for example `POST /auth/change-email`) and an unlisted method on a listed path answer 404 without invoking the handler.

| Method and path | Owner | Session | Ticket | Purpose |
|---|---|---|---|---|
| `GET /health` | Application | — | LAB-31 | Liveness, unchanged |
| `POST /auth/sign-up/email` | Better Auth | — | LAB-54 | Create an account with email and password, for an allowlisted tester only ([Admission](#admission-in-stage)) |
| `POST /auth/sign-in/email` | Better Auth | — | LAB-54 | Sign in with email and password |
| `GET /auth/get-session` | Better Auth | Cookie | LAB-54 | Read the current session |
| `POST /auth/sign-out` | Better Auth | Cookie | LAB-54 | Revoke the current session |
| `POST /auth/request-password-reset` | Better Auth | — | LAB-58 | Send a reset link |
| `GET /auth/reset-password/:token` | Better Auth | — | LAB-58 | Link target: checks the token and redirects to the trusted reset page |
| `POST /auth/reset-password` | Better Auth | — | LAB-58 | Set a new password with a token |
| `POST /auth/sign-in/social` | Better Auth | — | LAB-59, LAB-60 | Start Google or GitHub sign-in |
| `GET /auth/callback/:providerId` | Better Auth | — | LAB-59, LAB-60 | OAuth callback for `google` and `github`. Creates an account only for an allowlisted tester, never links to an existing account ([OAuth account linking](#oauth-account-linking)) |
| `POST /auth/delete-user` | Better Auth | Cookie | LAB-61 | Delete the signed-in account, with explicit confirmation and re-authentication ([Account deletion](#account-deletion)) |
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
| Log line | None (no Lambda invocation, or none written on a timeout) | The LAB-32 request line (see **Logs** below) | The LAB-32 request line (see **Logs** and **User id** below) |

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

- The application answers CORS, with Hono's `cors` middleware on `/auth/*` and `/v1/*`: the origin list above, `credentials: true`, methods `GET`, `POST` and `OPTIONS`, the request headers `Content-Type` and `Accept-Language`, and `exposeHeaders` `X-Request-ID`, `Retry-After` and `Content-Language`, the response headers the Web UI reads. The HTTP API has no `cors_configuration`, so one layer owns CORS and tests cover it.
- A preflight must reach the Lambda, so every exposed path has an API Gateway route that accepts `OPTIONS`: `ANY /auth/{proxy+}` covers the auth paths, and `/v1/me` gets `OPTIONS /v1/me` next to `GET /v1/me` (LAB-64). A preflight answers without a session.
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
| Sign-up or sign-in | Creates a database session row and sets the cookie. Password sign-up needs no email verification while stage access is restricted to authorized testers by the [admission control](#admission-in-stage); the policy is reviewed before access opens (D3) |
| Use | `expiresIn` 7 days, refreshed once a day of use (`updateAge` 1 day), so an active session slides (D4). `cookieCache` stays off, so a revoked session fails on the next request |
| Sign-out | Deletes the session row and clears the cookie |
| Password reset | Revokes every session of the user (`revokeSessionsOnPasswordReset: true`) |
| Account deletion | Deletes every session with the user |
| Sensitive action | Deletion needs explicit confirmation and the current password, or, for an account without a password, a sign-in with the OAuth provider in the last 5 minutes (D6, [Account deletion](#account-deletion)) |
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
| Email transport | Test transport that keeps messages in memory | SES, sender `no-reply@stage.certlab.app` (D7) | Terraform environment variable for the sender |
| Admission allowlist | Test fixtures | `/certlab/stage/auth/admission-allowlist` (tester email addresses) | SSM |

Tests never use stage values. A missing or empty required setting stops the Lambda at cold start with a log line that names the setting, never its value.

## Password reset

1. `POST /auth/request-password-reset` takes the email and a `redirectTo` on a trusted origin. It always answers `200` with the same body, whether the account exists or not.
2. For a known account with a password, the API emails a link to `https://api.stage.certlab.app/auth/reset-password/<token>?callbackURL=<redirectTo>`. The token is single use and expires after 1 hour (D5).
3. Opening the link checks the token and redirects to `redirectTo` with the token, or with an error when it is invalid or expired. In stage the reset page is `https://stage.certlab.app/reset-password`, which the Web UI builds in phase 1.6. Until then, the smoke reads the token from the redirect and calls step 4 directly.
4. `POST /auth/reset-password` takes the token and the new password. On success, the old password stops working and every session of the user is revoked. A used, expired or unknown token is rejected.
5. The link and the token never appear in logs, in the CI output or in tickets. Stage sends resets only to approved test recipients.

The route rate limits below apply to steps 1 and 4. LAB-58 tests every case.

## Account deletion

Decision D6. Better Auth 1.7 accepts `POST /auth/delete-user` without a password when the session is fresh (`freshAge`), and it does not delete `verification` rows, so the application adds the rules below with Better Auth hooks.

- **Immediate.** A valid request deletes the auth data of the account at once. There is no confirmation email: `sendDeleteAccountVerification` is not configured, the `token` body field is rejected and `GET /auth/delete-user/callback` is not in the route matrix.
- **Explicit confirmation.** The body carries `"confirm": true`. A request without it is rejected and the account stays.
- **Re-authentication, enforced on the server.** A `hooks.before` middleware on `/delete-user` reads the session and the accounts of the user before the endpoint runs:
  - An account with a credential (password) must send its current password. A request without `password` is rejected even when the session is fresh. The endpoint then verifies the password, and a wrong one keeps the library code `INVALID_PASSWORD`.
  - An account that only uses OAuth must sign in again with its provider right before: the hook accepts only a session created in the last 5 minutes (`session.createdAt`), independent of the global `freshAge`.
- **Responses.** Rejections are Better Auth-class responses with a stable upper-case `code`: `DELETE_CONFIRMATION_REQUIRED`, `PASSWORD_REQUIRED` or `REAUTHENTICATION_REQUIRED`. Clients map the code to a translated message, like the library codes.
- **Deleted records.** The library deletes the `user` row, its `account` rows (password and OAuth links) and its `session` rows, and clears the cookie. An `afterDelete` hook (`user.deleteUser.afterDelete`) deletes every `verification` row whose `value` is the user id, such as pending reset tokens. Other accounts are untouched.
- **Out of scope.** Data outside the auth tables (learning data, backups, logs) goes to the privacy handoff: phase 1.5 defines retention and deletion across data classes, and phase 3 covers backups and production. LAB-61 records the handoff.

LAB-61 tests: deletion with confirmation and the right password; rejection without confirmation, without a password on a fresh session of a password account, with a wrong password, with a `token` field and without a session; an OAuth-only account with a session older than 5 minutes is rejected and one that just signed in is deleted; after a deletion no `user`, `account`, `session` or `verification` row of the user remains and a pending reset token fails.

## OAuth account linking

Decision D2. A Google or GitHub sign-in never links automatically to an existing account with the same email, even when the provider reports the email as verified. The person signs in with the original method.

- Configuration: `account.accountLinking.enabled: false` and no `trustedProviders`. Better Auth 1.7 then rejects the sign-in and redirects to the error callback URL with `error=account_not_linked`, the stable code that clients map to a message pointing to the original sign-in method.
- The existing account is unchanged and no `account` row is added. Linking a provider from a signed-in session (`linkSocial`) is not in the route matrix in phase 1.4.
- LAB-59 and LAB-60 test, for each provider: an existing password account and a provider sign-in with the same email, with and without a verified email claim, answer `account_not_linked` and add no row; a new allowlisted email creates the account.

## Admission in stage

Decision D3 waives email verification only while stage access is restricted to authorized testers, so the restriction is a server-side requirement of the exposure, not a convention:

- The allowlist of tester email addresses lives in SSM as `/certlab/stage/auth/admission-allowlist` (`SecureString`), read at cold start like the other auth settings. It is never written in the repository, tickets, CI output or logs.
- A `databaseHooks.user.create.before` hook rejects the creation of a user whose email (lower-cased, exact match) is not on the list, with a Better Auth `APIError` 403 and the code `SIGN_UP_NOT_ALLOWED`. One hook covers both paths that create users in phase 1.4: `POST /auth/sign-up/email` and the first OAuth sign-in, where the callback redirects to the error callback URL with that code.
- Signing in to an existing allowlisted account is unaffected. Removing an address from the list blocks new accounts only; the maintainer deletes an existing one.
- An empty list creates no account. A missing parameter stops the Lambda at cold start, like any required setting.
- LAB-54 (email) and LAB-59, LAB-60 (OAuth) test that an allowlisted address creates the account, that any other address gets `SIGN_UP_NOT_ALLOWED` and no `user` row, and that the match ignores case.
- Opening stage beyond the testers needs the D3 review (email verification) and the stage privacy notice of phase 1.5.

## Rate limits

### Layers

| Layer | Scope | Response |
|---|---|---|
| API Gateway stage throttling | Every route, at the stage rate and burst of [stage-api-deploy.md](stage-api-deploy.md#logs-throttling-and-routes) (unchanged) | API Gateway 429, no request ID, no log line |
| Better Auth limiter | The `/auth/*` routes of the matrix, per rule below | 429 rewritten to the envelope (`rate_limited`, `Retry-After`) |
| Application limiter | Application routes, when one needs a rule | 429 `rate_limited`, through the LAB-43 helper |

### Policy (decision D8)

Each rule counts accepted requests per trusted client IP and route pattern. The window semantics are described below the table.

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
- **Window.** The counter keeps `count` and `lastRequest`, the time of the last accepted request, as the Better Auth 1.7 algorithm does. A request is accepted while `count` is below the limit, and each accepted request moves `lastRequest` to now. Once `count` reaches the limit, requests are rejected until a full window has passed since the last accepted request; the next request then restarts the counter at 1. A rejected request changes nothing. `Retry-After` is the time left until `lastRequest` plus the window, in whole seconds rounded up. The window is therefore counted from the last accepted request, not on fixed clock boundaries: a client that keeps sending at least once per window gets at most the limit before it must pause for a full window.
- **Shared counter.** The counters live in the `rateLimit` table of the same PostgreSQL (LAB-51 adds it). Lambda instances and cold starts share them, which the default in-memory storage would not.
- **Key without the concrete path.** Better Auth builds the key `<ip>|<path>` from the concrete request path, so `GET /auth/reset-password/<token>` would store a reset token in the table, and every callback value would get its own row. The configuration sets `rateLimit.customStorage` (the `consume(key, rule)` interface of Better Auth 1.7): it replaces the path part of the key with the pattern of the matching route-matrix row (for example `/reset-password/:token`) before it reads or writes, and it checks and increments in one conditional statement, as the library's database storage does. A path outside the matrix never reaches the handler, so it never gets a key.
- **Key source.** The IP is the one API Gateway saw, `requestContext.http.sourceIp` of the payload 2.0 event. The Lambda entry point removes any incoming value of an internal header (`x-certlab-client-ip`) and sets it from `sourceIp`; Better Auth reads only that header (`advanced.ipAddress.ipAddressHeaders`). `X-Forwarded-For` and any other client header are never trusted. The local Node server sets the same header from the socket address. Nothing sits in front of API Gateway in stage; a proxy added later (for example CloudFront) needs a new decision here.
- **Missing or invalid IP.** Without an IP, Better Auth falls back to one shared `no-trusted-ip` bucket per path, where one client could block everyone. The Lambda entry point and the local server reject an `/auth/*` request before the handler when the address is missing or is not a valid IPv4 or IPv6 address: 500 `internal_error` in the shared envelope, with a log line that names the reason, never the value.
- **IPv6.** Addresses are grouped by `/64`, the library default.
- **Failure criteria.** The limiter fails closed. When the counter cannot be read or written, the auth request answers 500 `internal_error` and logs only `errorType`. Auth needs the same database, so failing open would not keep the route working.
- **Logs.** A rejected request logs its line with status 429. The key (the IP) and the email are never logged.
- **Per account.** Phase 1.4 limits per IP only. Per-account limits and lockout belong to the hardening before public production ([design.md §8](design.md#8-security-baseline)).

LAB-56 owns the tests: below the limit passes, above it is rejected with `Retry-After`, the counter restarts only after a full window without an accepted request, keys are isolated per IP and route, no stored key contains a concrete path value such as a token, a request without a valid IP is rejected before the handler and never writes the `no-trusted-ip` key, and a new process or a second instance does not reset a shared counter.

## Email transport (decision D7)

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
- The execution role is console managed ([stage-api-deploy.md](stage-api-deploy.md#execution-role-and-bootstrap)): every new permission goes first through a reviewed pull request, then the maintainer applies it in the console, then CI applies the rest. The same order holds for widening the CI role ([Expanding the permissions](github-oidc-runbook.md#expanding-the-permissions)).

## Rollout in stage

### Order of a deploy

Every merge to `main` runs `Stage Terraform` one at a time (concurrency group `stage-terraform`), as [Triggers](stage-api-deploy.md#triggers) describes. Once LAB-53 adds the migration step, a run goes in this order:

1. **Build** the Lambda package of the commit.
2. **Plan and guard.** The existing plan and plan guard, and the reviewed plan digest for a dispatch with apply.
3. **Tip check.** The existing check that the revision is still the tip of `main`.
4. **Migrate**, only when the tip check passed on a run that applies: a push run of the tip of `main`, or a dispatch with apply and the reviewed digest. It applies the versioned SQL with the migrator credential. A failed migration stops the run: no apply and no smoke. A migration that is already applied is a no-op.
5. **Apply** the reviewed plan.
6. **Smoke.** `GET /health` as today; LAB-64 adds the auth smoke.

- The migration is the first write of a run and comes after every read-only check. A dispatch without apply and a superseded push run (the tip check skips its apply) never migrate and never read the migrator credential; pull requests never run the workflow.
- Only the migrate step reads the migrator credential. The tip check, the migration and the apply run back to back in the same job, and the concurrency group keeps other runs out in between.

Migrations are additive (expand first, contract in a later release), because the running Lambda keeps the previous code until the apply ends, and a failed apply leaves it on the new schema.

### Exposure point

Stage keeps a single API Gateway route, `GET /health`, until LAB-64. Code for auth can merge and deploy before that and stays unreachable: API Gateway answers 404 for `/auth/*` and `/v1/*` without invoking the Lambda. LAB-64 exposes the routes with one pull request that adds the API Gateway routes (`ANY /auth/{proxy+}`, `GET /v1/me` and `OPTIONS /v1/me` for the preflight) and the matching Lambda permissions, each limited to its route by `source_arn`. `ANY` reaches the Lambda for every method, and the mount allowlist answers 404 for the methods and paths outside the matrix.

### What blocks exposure

LAB-64 opens the routes only when all of these hold, each with evidence in its ticket:

- [x] The product decisions are approved and recorded in [Approved decisions](#approved-decisions) (LAB-49, 2026-12-16).
- [ ] The admission allowlist is in SSM and its tests pass for email sign-up and for OAuth (LAB-54, LAB-59, LAB-60).
- [ ] A versioned migration was applied by the pipeline, not by hand (LAB-51, LAB-53).
- [ ] `certlab_app` and `certlab_migrator` exist with their grants, each consumer reads only its parameter, and the owner credentials are replaced (LAB-52).
- [ ] Sign-up, sign-in, session, sign-out, cookie attributes and CORS pass their tests (LAB-54); the mount answers 404 outside the matrix (LAB-54); protected routes reject missing, invalid, expired and revoked sessions (LAB-55); the rate limits pass with a shared counter, path-free keys and the IP rejection (LAB-56).
- [ ] The SES identity is verified and a controlled send reached a test recipient (LAB-57), before the reset flow is smoked (LAB-58).
- [ ] The Google and GitHub stage apps exist with the stage callbacks and the no-linking rule passes its tests (LAB-59, LAB-60); deletion passes its confirmation, re-authentication and cleanup tests (LAB-61).
- [ ] The stage error alarms deliver to the private destination (LAB-50).
- [ ] Only allowlisted testers can create accounts. Opening stage to anyone else waits for the D3 review and the stage privacy notice of phase 1.5.

### Maintainer steps

Before the tickets that need them:

1. Done: the product decisions are approved (LAB-49, 2026-12-16).
2. Create the Neon roles and the two database parameters, verify them, then replace the owner credentials (LAB-52).
3. Generate the auth secret and store it as `/certlab/stage/auth/secret`, and store the tester email addresses as `/certlab/stage/auth/admission-allowlist` (LAB-54).
4. Create the SES domain identity, add its DKIM records on Cloudflare, verify the test recipients (LAB-57).
5. Register the Google and GitHub stage OAuth apps with the callbacks above and store their IDs and secrets in SSM (LAB-59, LAB-60).
6. Apply in the console each reviewed widening of the execution role (SSM reads, SES send) and of the CI role (migration parameter), before the merge whose plan needs it.

During and after the exposure (LAB-64):

7. Review and merge the exposure pull request, then confirm that its push run applied and passed the smoke.
8. Run the auth smoke with test accounts and record sanitized evidence: which layer answered each check, request IDs, never tokens, cookies, links or addresses.

### Roll back

- **Code.** Revert the merge on `main` through a pull request; the push run deploys the previous code. Additive migrations stay.
- **Exposure.** The fast path is the code revert: the routes stay in API Gateway, and the previous code answers them with the application 404. Removing the routes themselves is a delete, which the plan guard blocks: follow [Delete and recreate a resource](stage-api-deploy.md#delete-and-recreate-a-resource) for the routes and their Lambda permissions.
- **Credentials.** A leaked secret is rotated in SSM; a rotated auth secret signs every user out.

## Approved decisions

The maintainer approved these decisions on 2026-12-16, in LAB-49. Changing one later goes through the ticket it affects and an update of this page.

| ID | Decision | Approved rule | Affects |
|---|---|---|---|
| D1 | OAuth providers in phase 1.4 | Google and GitHub, as ADR-0005 and the roadmap state. Sign in with Apple stays in phase 3 | LAB-59, LAB-60 |
| D2 | OAuth sign-in with the email of an existing account | Never link automatically, even when the provider verified the email. Reject with `account_not_linked`; the person uses the original sign-in method ([OAuth account linking](#oauth-account-linking)) | LAB-59, LAB-60 |
| D3 | Email verification before sign-in | Not required for password sign-up while stage access is restricted to authorized testers ([Admission in stage](#admission-in-stage)). Reviewed before access opens | LAB-54, LAB-57, LAB-64 |
| D4 | Session length | 7 days, refreshed once a day of use, no cookie cache | LAB-54, LAB-55 |
| D5 | Reset token lifetime and sessions after a reset | 1 hour, single use; a reset revokes every session | LAB-58 |
| D6 | Account deletion | Immediate deletion of the auth data. Explicit confirmation and the current password, or a new sign-in with the OAuth provider for an OAuth-only account. No confirmation email ([Account deletion](#account-deletion)) | LAB-61 |
| D7 | Email transport, identity and sender | SES in sandbox, identity `stage.certlab.app`, sender `no-reply@stage.certlab.app`, verified test recipients only | LAB-57, LAB-58 |
| D8 | Initial rate limits per IP and route | The table in [Policy](#policy-decision-d8) | LAB-56 |
| D9 | Trusted origins in stage | `https://stage.certlab.app` only; the local Web UI talks to the local API, never to stage | LAB-54 |

Technical choices on this page that are not product decisions, and are reviewed with the code: the `/auth` mount outside `/v1` and its allowlist, CORS in the application, the 429 rewrite, the custom limiter storage and its path-free key, the `sourceIp` key and the IP rejection, the fail-closed rule, the admission hook and the 5-minute re-authentication window for OAuth-only deletion.

## Ticket map

| Ticket | What it takes from this page |
|---|---|
| LAB-43 | The common error contract (delivered separately) |
| LAB-50 | Alarms that gate the exposure |
| LAB-51 | Tables for users, accounts, sessions, verifications and the rate limit |
| LAB-52 | Roles, grants and parameters per consumer |
| LAB-53 | Migrate before the apply, fail closed, serialized runs |
| LAB-54 | Mount and its allowlist, cookies, origins, CORS, session lifecycle, admission for email sign-up, log sanitization |
| LAB-55 | Session check, 401 and 403, `userId` in the log line, `GET /v1/me` |
| LAB-56 | Rate-limit policy and window, key source and IP rejection, path-free storage key, 429 shape |
| LAB-57, LAB-58 | Email transport, reset flow |
| LAB-59, LAB-60 | OAuth apps, callbacks, no implicit linking (D2), admission on the first sign-in |
| LAB-61 | Deletion confirmation, server-side password and re-authentication, verification cleanup, privacy handoff |
| LAB-64 | Exposure point and preflight routes, gates, smoke, rollback |
