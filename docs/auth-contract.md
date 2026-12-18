# Authentication contract and stage rollout (phase 1.4)

How Better Auth runs in `apps/api`, and the order that turns authentication on in stage. Code and tests follow this page: a change to the behavior updates it in the same pull request.

- **Status:** Accepted. The product decisions D1 to D9 are in [Product decisions](#product-decisions).
- **Scope:** stage and local development. Production (phase 3) reuses the rules marked as such.
- **Baseline:** [ADR-0005](adr/0005-auth-better-auth.md) (Better Auth, PostgreSQL, Drizzle), [design.md §4.4, §4.5, §6.1, §8](design.md#45-authentication-routes-phase-14), the [Neon handoff](neon-stage-runbook.md#handoff-to-phase-14) and the [stage deploy contract](stage-api-deploy.md). The Web UI arrives in phase 1.6, so stage has no browser client yet.
- **Library:** `better-auth` and `@better-auth/core` are pinned at 1.7.30; the defaults quoted here are those of that version. One surprise: with `NODE_ENV=test`, 1.7.30 turns its origin and CSRF checks off unless `advanced.disableOriginCheck` and `advanced.disableCSRFCheck` are set, so the configuration sets both to `false` and the tests exercise the stage behavior.

## Summary

| Topic | Contract |
|---|---|
| Mount | Better Auth under `/auth/*`, outside `/v1`, only for the [route matrix](#route-matrix) |
| Responses | Three layers, each with its own shape ([Response classes](#response-classes)) |
| Cookies | Host-only, `Secure`, `HttpOnly`, `SameSite=Lax`, prefix per environment |
| Origins and CORS | Stage trusts `https://stage.certlab.app` only; CORS in the application |
| Session | Database sessions, 7 days, refreshed daily (D4) |
| Rate limits | Per trusted IP and route pattern, in PostgreSQL (D8) |
| Admission | Single-use maintainer invite per email (D3); OAuth never links automatically (D2) |
| Deletion | Immediate, confirmed and re-authenticated (D6) |
| Credentials | SSM `SecureString` per consumer |
| Rollout | Migrate between two tip checks, then apply and smoke; routes open only in the exposure pull request |

## Common error contract

Application routes share one error contract. This page relies on it and does not redefine it:

- Envelope `{ error: { code, message, details? } }`, validated by the shared Zod schema in `packages/contracts`.
- Fixed codes by status: 400 `bad_request`, 401 `unauthorized`, 403 `forbidden`, 404 `not_found`, 409 `conflict`, 413 `payload_too_large`, 422 `unprocessable`, 429 `rate_limited`, any other 4xx `request_failed`. An OpenAPI validation failure is 400 `validation_failed` with sanitized `details` (paths and validation codes only). Every 5xx is 500 `internal_error`.
- `message` follows `Accept-Language` (`en` or `pt-BR`, fallback `en`), with `Content-Language` and `Vary: Accept-Language`. `Retry-After` is kept on 429 and `WWW-Authenticate` on 401 when the handler sets them.
- A code specific to one flow is an explicit extension of the shared code list, added and tested with that flow.

## Route matrix

The Better Auth handler is mounted under `/auth/*`, with `basePath: '/auth'`. Like `GET /health`, it sits outside `/v1`: its paths and bodies are the library's contract, not a versioned Certlab resource. Application routes keep the `/v1` rule of [design.md §4.4](design.md#44-api-style).

**The mount is an explicit allowlist.** The Hono wrapper calls the handler only for the method and route pattern of a Better Auth row below:

- Any other method or path under `/auth/*` answers the application 404 (`not_found`) without reaching Better Auth, so a library upgrade that adds endpoints opens none.
- `disabledPaths` also lists the known unused library paths, as a second layer.
- CORS preflight (`OPTIONS`) is answered by the CORS middleware before the allowlist.
- A new path needs its own row here, a rate-limit rule and tests.

| Method and path | Owner | Session | Purpose |
|---|---|---|---|
| `GET /health` | Application | — | Liveness, unchanged |
| `POST /auth/sign-up/email` | Better Auth | — | Create an account with email and password, only with a valid invite for that email ([Admission](#admission-in-stage)) |
| `POST /auth/sign-in/email` | Better Auth | — | Sign in with email and password |
| `GET /auth/get-session` | Better Auth | Cookie | Read the current session |
| `POST /auth/sign-out` | Better Auth | Cookie | Revoke the current session |
| `POST /auth/request-password-reset` | Better Auth | — | Send a reset link, only to an account with a password ([Password reset](#password-reset)) |
| `GET /auth/reset-password/:token` | Better Auth | — | Link target: checks the token and redirects to the trusted reset page |
| `POST /auth/reset-password` | Better Auth | — | Set a new password with a token, only on an account that already has a password |
| `POST /auth/sign-in/social` | Better Auth | — | Start Google or GitHub sign-in. A first sign-in carries the invite ([Admission](#admission-in-stage)) |
| `GET /auth/callback/:providerId` | Better Auth | — | OAuth callback for `google` and `github`. Creates an account only with a valid invite and a provider-verified email, never links to an existing account ([OAuth account linking](#oauth-account-linking)) |
| `POST /auth/delete-user` | Better Auth | Cookie | Delete the signed-in account, with explicit confirmation and re-authentication ([Account deletion](#account-deletion)) |
| `GET /v1/me` | Application | Required | Minimal protected route: returns the authenticated user id |

`GET /v1/me` is the planned name. Another name is fine if it is an application route under `/v1`, documented in OpenAPI.

## Response classes

Three layers can answer a request to `api.stage.certlab.app`. Evidence and smoke records always state which one answered.

| Requirement | API Gateway | Better Auth handler | Application routes |
|---|---|---|---|
| Example | Throttling 429, 404 of a path with no route, 500 or 503 on an integration failure or Lambda timeout | Wrong password, invalid token, OAuth error, session errors | `GET /health`, `GET /v1/me`, the application 404 and 500 |
| Body | API Gateway JSON (`{"message": ...}`) | Better Auth JSON (an upper-case `code` and an English `message`) | Shared envelope ([Common error contract](#common-error-contract)) |
| OpenAPI | Not documented | Not in the Certlab OpenAPI document; listed in the route matrix. The Better Auth `openAPI` plugin is off in stage | Each route is in the generated OpenAPI document, with its error responses and the session requirement |
| Zod | — | Better Auth validates its own bodies | Inputs and outputs use schemas from `packages/contracts` |
| `Accept-Language` | Ignored | Ignored: messages stay in English. Clients map the `code` to their own translation keys | `message` in `en` or `pt-BR`, `Content-Language`, `Vary` |
| `X-Request-ID` | Absent | Present: the `requestId()` middleware runs before the mount | Present |
| Log line | None (no Lambda invocation, or none written on a timeout) | The request line (see **Logs** below) | The request line (see **Logs** and **User id** below) |

Rules for the handler boundary:

- **Two exceptions use the envelope.**
  - The mount rewrites a Better Auth 429 into the envelope with code `rate_limited`, a localized message and `Retry-After` from the library's `X-Retry-After` header, so every rate-limit response of the Lambda has one shape.
  - A request without a trusted IP is rejected before the handler with 500 `internal_error` ([Rate limits](#rate-limits)).
  - Every other Better Auth response passes through unchanged (apart from the session token below), including the rejections this page adds with hooks (`SIGN_UP_NOT_ALLOWED`, `PASSWORD_REQUIRED` and the other upper-case codes).
- **Session token only in the cookie.** Better Auth 1.7.30 returns the session token in the body of sign-up and sign-in (`token`) and of get-session (`session.token`). The mount removes that one field from a successful JSON body and keeps the rest of the body, the status and every header, cookies included; error bodies are unchanged. The bearer plugin is not installed, so the unsigned token authenticates nothing.
- **Logs.** The request line logs the route pattern `/auth/*`, never the path, because a reset path carries a token. Better Auth's logger goes through the application logger at `warn` or higher and never logs a body, a cookie, a token, an email address or a password.
- **User id.** On application routes behind the session check, the request line adds `userId`, the opaque Better Auth user id ([design.md §10](design.md#10-observability)). It never logs the email address or the session token.
- **Unexpected errors.** An exception that escapes the handler answers 500 `internal_error` and logs only `errorType`. A 500 that Better Auth builds itself passes through and must carry no internal detail.

## Origins, cookies and session

### Origins

| Environment | API (`baseURL`) | Trusted origins (`trustedOrigins` and CORS) |
|---|---|---|
| Local | `http://localhost:3000` | `http://localhost:<web-port>` (the Vite port chosen in phase 1.6) |
| Stage | `https://api.stage.certlab.app` | `https://stage.certlab.app` |
| Production (phase 3) | `https://api.certlab.app` | `https://certlab.app` |

- **No cross-environment trust.** Stage never trusts a production origin or `localhost`, and production never trusts a stage origin. All hosts are the same site `certlab.app` ([design.md §6.1](design.md#61-domain)), so the allowlist and the cookie scope separate them, not `SameSite`.
- **Return destinations.** `callbackURL`, `redirectTo`, `errorCallbackURL` and `newUserCallbackURL` must match a trusted origin.
  - OAuth errors without an `errorCallbackURL` go to `onAPIError.errorURL`, the trusted page `https://stage.certlab.app/auth/error`, with the code in the `error` query parameter (for example `error=account_not_linked`). The library's own `/auth/error` page is not in the allowlist. Until the Web UI exists, the smoke reads the code from the `Location` header.
  - An absolute destination of a mutation must be on the list above, checked before the session changes with the codes of the library, and passed on percent-encoded when it holds characters a header cannot carry.
  - A relative path keeps the library's validation and is encoded the same way, still relative. An encoded path that no longer passes the library's relative rules, such as one that resolves to `//host`, is refused with the same code.
- **Origin and CSRF checks stay on** (no `disableOriginCheck`, no `disableCSRFCheck`): cookie-bearing mutations need a trusted `Origin`. The mount applies the same rule before the handler with the list above only. Better Auth 1.7.30 also trusts its own `baseURL` and reads `Referer` when `Origin` is missing; the mount does neither.
- **Application mutations.** A future application mutation that uses the session cookie checks `Origin` against the same list before its handler runs.

### CORS

- The application answers CORS, with Hono's `cors` middleware on `/auth/*` and `/v1/*`:
  - origins: the list above, with `credentials: true`;
  - methods: `GET`, `POST` and `OPTIONS`;
  - request headers: `Content-Type`, `Accept-Language` and `X-Certlab-Invite` ([Admission](#admission-in-stage));
  - `exposeHeaders`: `X-Request-ID`, `Retry-After` and `Content-Language`, the headers the Web UI reads.
- The HTTP API has no `cors_configuration`, so one layer owns CORS and tests cover it.
- A preflight must reach the Lambda, so every exposed path has an API Gateway route that accepts `OPTIONS`: `ANY /auth/{proxy+}` covers the auth paths, and `/v1/me` gets `OPTIONS /v1/me` next to `GET /v1/me`. A preflight answers without a session.
- An origin outside the list gets no `Access-Control-Allow-Origin` header, and the origin check rejects its mutations.

### Cookies

| Attribute | Value | Why |
|---|---|---|
| Set by | `api.stage.certlab.app` only | The session belongs to the API host |
| `Domain` | None (host-only, `crossSubDomainCookies` disabled) | Cookies never cross between stage and production hosts |
| `Secure` | Always in stage and production (`useSecureCookies: true`) | Does not depend on the library inferring it from the protocol, `baseURL` or `NODE_ENV` |
| `HttpOnly` | Yes | The Web UI never reads the token |
| `SameSite` | `Lax` | The Web UI and the API are the same site. `Lax` keeps the OAuth state cookie on the top-level callback, which `Strict` would drop |
| Prefix | `cookiePrefix` `certlab-stage` in stage, `certlab` in production, `certlab-local` locally. Better Auth adds `__Secure-` when cookies are secure | Names never collide between environments |
| Secret | One `BETTER_AUTH_SECRET` per environment | A cookie from one environment never validates in another |

Production (phase 3) also evaluates the `__Host-` prefix, which forbids a `Domain` attribute and blocks cookie tossing from subdomains.

### Who receives the cookie

The API sets the cookie on `api.stage.certlab.app`. The Web UI on `stage.certlab.app` (phase 1.6) calls the API with `credentials: 'include'`, and the browser attaches the cookie because both hosts are the same site; the Web UI never sees the value. Until then, the auth smoke keeps the cookie in a cookie jar and sends `Origin: https://stage.certlab.app` on mutations.

### Session lifecycle

| Event | Behavior |
|---|---|
| Sign-up or sign-in | Creates a database session row and sets the cookie. Password sign-up needs no email verification while [admission](#admission-in-stage) limits stage to invited testers (D3). The short session of the library (`rememberMe: false`) is not offered: the option is set back to `true`, so every session follows D4 |
| Use | `expiresIn` 7 days, refreshed once a day of use (`updateAge` 1 day), so an active session slides (D4). `cookieCache` stays off, so a revoked session fails on the next request |
| Sign-out | Deletes the session row and clears the cookie. A body that fails the endpoint schema answers 400 and keeps the session. When the delete fails, it logs only the error type, answers 500 with an empty body and keeps the cookie, so the client can repeat the sign-out |
| Password reset | Revokes every session of the user (`revokeSessionsOnPasswordReset: true`) |
| Account deletion | Deletes every session with the user ([Account deletion](#account-deletion)) |
| Expiry | An expired, revoked or unknown session is no session: 401 `unauthorized` on application routes |

## Configuration per environment

Non-secret values are Lambda environment variables declared in Terraform. Secrets live in SSM Parameter Store as `SecureString`, and the Lambda reads them at cold start. They never go to Lambda environment variables, GitHub secrets, Git or logs. The parameter names are the contract; the maintainer creates the values.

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
| Admission invites | Test fixtures | Rows of the `stage_invite` table: email, token hash, expiry, consumption time (never the token) | Database, issued by the maintainer |

Tests never use stage values. A missing or empty required setting stops the Lambda at cold start with a log line that names the setting, never its value.

## Database transactions

Admission, reset and deletion rely on Better Auth running each flow in one database transaction. In 1.7.30 that holds only with a real transaction in the adapter and the driver:

- **Adapter.** `drizzleAdapter(db, { provider: 'pg', transaction: true })`. With the default `false`, every write commits as it runs and nothing rolls back.
- **Driver.** One with interactive transactions on the pooled endpoint: `drizzle-orm/node-postgres` with a `pg` pool, or `drizzle-orm/neon-serverless` with the `@neondatabase/serverless` pool (WebSocket). The tests use the same driver. `drizzle-orm/neon-http` is excluded: its `transaction()` throws.
- **Writes of the custom hooks.** The invite check and consumption (`user.create.before`), the reset veto (`verification.create.before`) and the deletion cleanup (`user.delete.before`) read and write through `getCurrentAdapter(ctx.context.adapter)` of `@better-auth/core/context`, never a separate Drizzle client, which would write outside the transaction.
- **Tests.** Atomicity tests run on a real PostgreSQL through the chosen driver, never a memory adapter. Each injects an error after the first write and checks that every write is gone; one runs with `transaction: false` and must fail.

## Password reset

Decision D5. Better Auth 1.7 issues a reset token for any user it finds by email and, when the user has no credential account, creates one on reset. That would let a reset add a password to an OAuth-only account, so both steps are limited to accounts that already have a password:

1. `POST /auth/request-password-reset` takes the email and a `redirectTo` on a trusted origin. It always answers `200` with the library's generic body, whether the account exists, has a password or not.
2. **Request check.** A `databaseHooks.verification.create.before` hook vetoes (returns `false` for) a `reset-password:` row whose user has no `credential` account. The library answers the same generic body and sends no email. For an account with a password, the API emails `https://api.stage.certlab.app/auth/reset-password/<token>?callbackURL=<redirectTo>`. The token is single use and expires after 1 hour.
3. Opening the link checks the token and redirects to `redirectTo` with the token, or with an error when it is invalid or expired. The stage reset page is `https://stage.certlab.app/reset-password` (phase 1.6); until then, the smoke reads the token from the redirect and calls step 4 directly.
4. **Consume check.** A `hooks.before` middleware on `POST /reset-password` rejects with `INVALID_TOKEN`, before the endpoint runs, when the user of the token has no `credential` account, so the library never creates one. Otherwise the new password replaces the old one and every session of the user is revoked. A used, expired or unknown token is rejected.
5. The link and the token never appear in logs, CI output or tickets. Stage sends resets only to approved test recipients.

The [route rate limits](#policy-decision-d8) apply to steps 1 and 4.

## Account deletion

Decision D6. Better Auth 1.7 accepts `POST /auth/delete-user` without a password when the session is fresh (`freshAge`), and it does not delete `verification` rows. The application adds these rules with hooks:

- **Immediate.** A valid request deletes the auth data at once. No confirmation email: `sendDeleteAccountVerification` is not configured, the `token` body field is rejected and `GET /auth/delete-user/callback` is not in the route matrix.
- **Explicit confirmation.** The body carries `"confirm": true`. Without it, the request is rejected and the account stays.
- **Re-authentication, on the server.** A `hooks.before` middleware on `/delete-user` reads the session and the user's accounts before the endpoint runs:
  - An account with a password must send its current password, even on a fresh session. A wrong one keeps the library code `INVALID_PASSWORD`.
  - An OAuth-only account must sign in again with its provider right before: only a session created in the last 5 minutes (`session.createdAt`) passes, independent of `freshAge`.
- **Responses.** Rejections are Better Auth-class responses with a stable upper-case `code`: `DELETE_CONFIRMATION_REQUIRED`, `PASSWORD_REQUIRED` or `REAUTHENTICATION_REQUIRED`.
- **One transaction.** The library deletes the `user` row, its `account` rows and its `session` rows in one transaction, then clears the cookie. A `databaseHooks.user.delete.before` hook runs inside that transaction, before those deletes, and deletes every `verification` row whose `value` is the user id (such as pending reset tokens), through `getCurrentAdapter` ([Database transactions](#database-transactions)).
  - If the cleanup fails, the hook throws and the transaction rolls back: the account stays whole and the request can be repeated with the same session.
  - The hook never returns `false`, which would skip the deletion without an error. The after-commit `afterDelete` callback is not used for cleanup.
- **Out of scope.** Data outside the auth tables (learning data, backups, logs) follows the privacy work of phase 1.5 and phase 3.

## OAuth account linking

Decision D2. A Google or GitHub sign-in never links automatically to an existing account with the same email, even when the provider verified the email. The person signs in with the original method.

- Configuration: `account.accountLinking.enabled: false` and no `trustedProviders`. Better Auth 1.7 rejects the sign-in and redirects to the error callback URL (or `onAPIError.errorURL`, see [Origins](#origins)) with `error=account_not_linked`, which clients map to a message pointing to the original method.
- The existing account is unchanged and no `account` row is added. Linking a provider from a signed-in session (`linkSocial`) is not in the route matrix.

## Admission in stage

Decision D3 waives email verification only while stage is limited to authorized testers. A list of addresses would check only what a person types, and sign-up without verification never proves ownership. So the exposure requires a server-side admission proof that the maintainer issues.

- **Invite.** The maintainer issues one invite per tester with a maintainer-only command that runs outside the Lambda, with a maintainer database credential ([apps/api/README.md](../apps/api/README.md)).
  - The command takes the email, generates a random 32-byte token, prints it once for the maintainer to hand over privately, and stores a `stage_invite` row: the lower-cased email, the SHA-256 hash of the token, an expiry (7 days) and an empty consumption time.
  - The token is never stored, written in the repository, tickets, CI output or logs.
  - The runtime role reads invites and sets the consumption time only; it cannot create one.
- **Where the proof travels.** Email sign-up sends the token in the `X-Certlab-Invite` header of `POST /auth/sign-up/email`. A first OAuth sign-in sends it in the same header of `POST /auth/sign-in/social`; a `hooks.before` middleware hashes it and stores the hash with `addOAuthServerContext`, the server-trusted part of the OAuth state, so it reaches the callback. The client-controlled `additionalData` is never read for admission.
- **Check and consumption, in the user transaction.** A `databaseHooks.user.create.before` hook runs in the transaction that creates the user, on both paths. It accepts only when:
  - the invite hash matches a row with the same email as the new user, not expired and not consumed;
  - on the OAuth path, the provider reported the email as verified.

  It consumes the row in the same transaction with a conditional update (consumption time still empty, one row affected), so two concurrent sign-ups cannot use one invite and a later failure rolls the consumption back. Both writes use the transaction-bound adapter ([Database transactions](#database-transactions)). Otherwise it throws a Better Auth `APIError` 403 with `SIGN_UP_NOT_ALLOWED`; on the OAuth path the callback redirects to the error URL with that code.
- Signing in to an existing account is unaffected. An unused invite expires, or the maintainer deletes it. Removing an existing tester means deleting the account.
- Opening stage beyond invited testers needs the D3 review (email verification) and the stage privacy notice of phase 1.5.

## Rate limits

### Layers

| Layer | Scope | Response |
|---|---|---|
| API Gateway stage throttling | Every route, at the stage rate and burst of [stage-api-deploy.md](stage-api-deploy.md#logs-throttling-and-routes) | API Gateway 429, no request ID, no log line |
| Better Auth limiter | The `/auth/*` routes of the matrix, per rule below | 429 rewritten to the envelope (`rate_limited`, `Retry-After`) |
| Application limiter | Application routes, when one needs a rule | 429 `rate_limited`, through the shared error helper |

### Policy (decision D8)

Each rule counts accepted requests per trusted client IP and route pattern.

| Route | Limit | Window |
|---|---|---|
| `POST /auth/sign-in/email` | 5 | 60 s |
| `POST /auth/sign-up/email` | 5 | 10 min |
| `POST /auth/request-password-reset` | 3 | 15 min |
| `POST /auth/reset-password` | 5 | 15 min |
| `POST /auth/delete-user` | 3 | 10 min |
| `POST /auth/sign-in/social`, `GET /auth/callback/:providerId` | 10 | 60 s |
| Any other enabled `/auth/*` route | 100 | 10 s (the library default) |

- **Enabled explicitly.** Better Auth turns its limiter on only when `NODE_ENV` is `production`, so the configuration sets `rateLimit.enabled: true`.
- **Window.** As in Better Auth 1.7, the counter keeps `count` and `lastRequest` (the last accepted request). At the limit, requests are rejected until a full window has passed since `lastRequest`, and the next one restarts the counter at 1. A rejected request changes nothing. `Retry-After` is the time left until `lastRequest` plus the window, in whole seconds rounded up.
- **Shared counter.** The counters live in the `rate_limit` table of the same PostgreSQL ([apps/api/README.md](../apps/api/README.md#database)), shared by every Lambda instance and cold start.
- **Key without the concrete path.** `rateLimit.customStorage` (the `consume(key, rule)` interface) replaces the concrete path of the `<ip>|<path>` key with the route-matrix pattern (for example `/reset-password/:token`), so no token is stored, and checks and increments in one conditional statement.
- **Key source.** The Lambda entry point drops any incoming `x-certlab-client-ip` header and sets it from `requestContext.http.sourceIp` (payload 2.0); the local server uses the socket address. Better Auth reads only that header (`advanced.ipAddress.ipAddressHeaders`); `X-Forwarded-For` is never trusted. A proxy in front of API Gateway would need a new decision.
- **Missing or invalid IP.** Rejected before the handler with 500 `internal_error`, logging the reason, never the value; otherwise Better Auth would use one shared `no-trusted-ip` bucket where one client blocks everyone.
- **IPv6.** Addresses are grouped by `/64`, the library default.
- **Fail closed.** When the counter cannot be read or written, the auth request answers 500 `internal_error` and logs only `errorType`.
- **Logs.** A rejected request logs its line with status 429. The key (the IP) and the email are never logged.
- **Per account.** Only per-IP limits for now. Per-account limits and lockout belong to the hardening before public production ([design.md §8](design.md#8-security-baseline)).

## Email transport (decision D7)

- Amazon SES in `us-east-1`, in the stage account, in sandbox mode: SES delivers only to verified recipients, which is what stage needs.
- Identity: the domain `stage.certlab.app`, verified with Easy DKIM. The maintainer creates the DKIM CNAMEs (and, with a custom MAIL FROM domain, its MX and SPF records) by hand on Cloudflare, DNS only ([design.md §6.1](design.md#61-domain)).
- Sender `no-reply@stage.certlab.app`. Recipients are test addresses verified by the maintainer, never written in the repository or in tickets.
- The Lambda sends through the SES API. Its execution role gets `ses:SendEmail` on the identity ARN only, with a condition on the sender address.
- Tests use a transport that keeps messages in memory and assert that no message, recipient or credential reaches the logs.

## Credentials per consumer

| Consumer | Reads | Never reads |
|---|---|---|
| Stage Lambda (execution role `stage-certlab-api`) | `/certlab/stage/database/runtime-url` and `/certlab/stage/auth/*` (`ssm:GetParameter` on those ARNs; the AWS managed key `aws/ssm` decrypts them) and `ses:SendEmail` on the stage identity | `migration-url` |
| Migration step in CI (OIDC role, Environment `stage`) | `/certlab/stage/database/migration-url` | `runtime-url`, `/certlab/stage/auth/*` |
| Agents | Nothing secret. AWS reads with the `certlab-stage-read` profile only, whose inline deny blocks the decryption of every `SecureString` ([stage-bootstrap.md](stage-bootstrap.md#no-secret-values-for-the-read-profile)); database reads through `certlab_readonly` | Every value above |

- Database roles follow the [Neon handoff](neon-stage-runbook.md#handoff-to-phase-14): `certlab_app` on the pooled endpoint for the runtime, `certlab_migrator` on the direct endpoint for migrations.
- Google and GitHub each get a stage OAuth app with the callback `https://api.stage.certlab.app/auth/callback/google` or `.../callback/github`. Production gets its own apps in phase 3.
- The execution role is console managed ([stage-api-deploy.md](stage-api-deploy.md#execution-role-and-bootstrap)): a new permission goes first through a reviewed pull request, then the maintainer applies it in the console, then CI applies the rest. The same order holds for widening the CI role ([Expanding the permissions](github-oidc-runbook.md#expanding-the-permissions)).

## Rollout in stage

### Order of a deploy

Every merge to `main` runs `Stage Terraform` one at a time (concurrency group `stage-terraform`), as [Triggers](stage-api-deploy.md#triggers) describes. A run goes in this order:

1. **Build** the Lambda package of the commit.
2. **Plan and guard.** The plan, the plan guard, and the reviewed plan digest for a dispatch with apply.
3. **Tip check before the migration.** The revision must still be the tip of `main`.
4. **Migrate**, only when step 3 passed on a run that applies: a push run of the tip of `main`, or a dispatch with apply and the reviewed digest.
   - The [migration step](stage-api-deploy.md#migrations) applies every pending migration and its journal row in one transaction (drizzle-orm 0.45.4), so a failure rolls back the batch. Migrations use only statements PostgreSQL allows in a transaction (no `CREATE INDEX CONCURRENTLY`).
   - It fails before migrating when an unapplied migration has a timestamp older than or equal to the newest applied one, which the migrator would skip silently, or when two migrations share a timestamp.
   - Then it runs `apps/api/db/roles/grants.sql` and `verify-grants.sql` with the same credential ([Database roles](neon-stage-runbook.md#database-roles)).
   - A failed migration, grant or check stops the run: no apply and no smoke. Re-runs are no-ops.
5. **Tip check again, right before the apply.** The concurrency group keeps other runs out but does not stop a merge, so `main` can advance during the migration. A superseded push run skips the apply and the smoke; a dispatch fails.
6. **Apply** the reviewed plan.
7. **Smoke.** `GET /health`, plus the auth smoke once auth is exposed.

- The migration is the first write of a run and comes after every read-only check. A dispatch without apply and a push run superseded at step 3 never migrate and never read the migrator credential; pull requests never run the workflow. Only the migrate step reads the migrator credential.
- Migrations are additive (expand first, contract in a later release): the running Lambda keeps the previous code until the apply ends, so that code must work on the new schema.

| State after a run | What happens next |
|---|---|
| Migration failed with a SQLSTATE that [Schema revision](stage-api-deploy.md#schema-revision) classifies as unchanged: the batch rolled back | Fix the migration in a new pull request |
| A step failed before any SQL ran (parameter, connection, role check, lock, journal read or guard) | Follow the row of that failure in [Migration failure and resume](stage-api-deploy.md#migration-failure-and-resume) |
| Result inconclusive (such as `08007`, `40003` or a cancelled step): the batch may have committed | Reconcile the schema first, from the `Schema revision` line of an authorized run, then decide whether SQL needs a fix |
| Migration applied, grants or check failed: the runtime may lack a privilege; live code unchanged | Fix the cause; the next run migrates (no-op) and reruns both files before it applies |
| Migration applied, apply skipped or failed: schema ahead of the live code, which still works because migrations are additive | The next run of the tip migrates (no-op) and applies |
| Migration and apply passed, smoke failed | [Roll back](#roll-back) the runtime code; the migration stays on `main` |

### Exposure point

Stage keeps a single API Gateway route, `GET /health`, until the exposure pull request. Auth code can merge and deploy before that and stays unreachable: API Gateway answers 404 for `/auth/*` and `/v1/*` without invoking the Lambda.

The exposure pull request adds the API Gateway routes `ANY /auth/{proxy+}`, `GET /v1/me` and `OPTIONS /v1/me` (preflight), and the matching Lambda permissions, each limited to its route by `source_arn`. `ANY` reaches the Lambda for every method; the mount allowlist answers 404 outside the matrix.

### What blocks exposure

The exposure pull request opens the routes only when all of these hold, each with evidence in its ticket:

- [x] The product decisions are approved ([Product decisions](#product-decisions)).
- [ ] Invite admission passes its tests for email sign-up and OAuth, and the maintainer command issues invites.
- [ ] A versioned migration was applied by the pipeline, not by hand, in a run that passed both tip checks.
- [ ] `certlab_app` and `certlab_migrator` exist with their grants, each consumer reads only its parameter, and the owner credentials are replaced.
- [ ] Sign-up, sign-in, session, sign-out, cookie attributes and CORS pass their tests; the mount answers 404 outside the matrix; protected routes reject missing, invalid, expired and revoked sessions; the rate limits pass with a shared counter, path-free keys and the IP rejection.
- [ ] The SES identity is verified and a controlled send reached a test recipient before the reset flow is smoked; the reset is refused for an OAuth-only account.
- [ ] The Google and GitHub stage apps exist with the stage callbacks, and the no-linking rule passes its tests; deletion passes its confirmation, re-authentication and cleanup tests.
- [ ] The automated checks and the auth smoke pass, and an unexpected 5xx fails them. There is no load suite. The CloudWatch error alarms help investigate a failure; they are not a gate.
- [ ] Only invited testers can create accounts. Opening stage to anyone else waits for the D3 review and the stage privacy notice of phase 1.5.

### Maintainer steps

Before the tickets that need them:

1. Create the Neon roles and the two database parameters, verify them, then replace the owner credentials.
2. Generate the auth secret and store it as `/certlab/stage/auth/secret`.
3. Create the SES domain identity, add its DKIM records on Cloudflare, and verify the test recipients.
4. Register the Google and GitHub stage OAuth apps with the callbacks above, and store their IDs and secrets in SSM.
5. Apply in the console each reviewed widening of the execution role (SSM reads, SES send) and of the CI role (migration parameter), before the merge whose plan needs it.

During and after the exposure:

6. Issue one invite per tester with the maintainer command and hand each token over privately.
7. Review and merge the exposure pull request, then confirm that its push run applied and passed the smoke.
8. Run the auth smoke with test accounts and record sanitized evidence: which layer answered each check and the request IDs. Never tokens, invites, cookies, links or addresses.

### Roll back

- **Code.** Revert only the runtime code of the merge on `main` through a pull request; the push run deploys the previous code. Additive migrations stay applied, so their SQL files, snapshots and journal entries stay on `main` ([Roll back](stage-api-deploy.md#roll-back)).
- **Exposure: turn auth off, do not revert.** Reverting the exposure pull request plans the deletion of the routes; the plan guard blocks it, and the routes keep reaching the deployed auth code.
  - The fast path is the Terraform environment variable `AUTH_ENABLED`. At cold start it decides whether the app mounts `/auth/*`, registers `/v1/me` and installs the CORS middleware of those paths ([CORS](#cors)), so no preflight answers `204` when it is `false`.
  - A pull request that sets it to `false` is an in-place update that the guard allows. It replaces the execution environments, and the Lambda then answers every exposed route with the application 404. The exposure pull request tests both values first, including an `OPTIONS` preflight that answers 404 with `false`.
  - Removing the routes themselves is a delete: follow [Delete and recreate a resource](stage-api-deploy.md#delete-and-recreate-a-resource) for the routes and their Lambda permissions.
  - A failed migration stops every push run before the apply ([Order of a deploy](#order-of-a-deploy), step 4), so `AUTH_ENABLED=false` cannot reach the Lambda. Then the maintainer stops the API by hand ([Failure, drift and rollback limits](stage-api-deploy.md#failure-drift-and-rollback-limits)) and later follows **Resume after a manual shutdown** below.
- **Credentials.** A leaked secret is rotated in SSM. A warm execution environment keeps the old auth secret, and keeps accepting cookies signed with it, until it is replaced. Rotating the auth secret takes three steps:
  1. The maintainer stores the new value in `/certlab/stage/auth/secret`.
  2. A pull request changes the non-secret `AUTH_SECRET_VERSION` environment variable in Terraform. Its push run updates the function configuration, so Lambda replaces every execution environment and the new ones read the new secret.
  3. A check confirms that a cookie signed with the old secret is rejected: `GET /auth/get-session` returns no session and `GET /v1/me` answers 401.

  Every user is signed out only after step 3 passes. If a failed migration blocks the push run, step 2 waits for the migration fix; until then, only the manual shutdown of the API stops old cookies.
- **Resume after a manual shutdown.** Fixing the migration does not bring the API back by itself: the workflow is disabled, and resources may have been deleted and removed from the state. The API comes back with auth off first:
  1. With the workflow still disabled, merge the migration fix. In the same pull request, set `AUTH_ENABLED` to `false` and, when the secret was rotated, change `AUTH_SECRET_VERSION` (the new value is already in SSM).
  2. Restore in the console the CI policy this code expects, if the shutdown restored an older one. Then enable `Stage Terraform` again.
  3. Run a dispatch with apply and the reviewed digest. It migrates, recreates the deleted resources and deploys with auth off: `/auth/*` and `/v1/me` answer the application 404, and `GET /health` answers 200.
  4. Turn auth on in a pull request that sets `AUTH_ENABLED` to `true`. Its apply reopens auth on the public domain at once; that is accepted for stage, where only invited testers have accounts. The push run replaces every execution environment, so every later request reads the current secret.
  5. Right after that push run, run the auth smoke. When the secret was rotated, include step 3 of the rotation. If any check fails, turn auth off again with a pull request that sets `AUTH_ENABLED` to `false`, or stop the API by hand when a deploy cannot run.

## Product decisions

Approved by the maintainer. A change goes through the ticket it affects and an update of this page. Every other rule on this page is technical and changes with a reviewed pull request.

| ID | Decision |
|---|---|
| D1 | OAuth with Google and GitHub; Sign in with Apple in phase 3 |
| D2 | Never link an OAuth sign-in to an existing email automatically ([OAuth account linking](#oauth-account-linking)) |
| D3 | No email verification while invites limit stage to testers ([Admission in stage](#admission-in-stage)); reviewed before access opens |
| D4 | Sessions last 7 days, refreshed once a day of use, no cookie cache |
| D5 | Reset token valid 1 hour, single use; a reset revokes every session ([Password reset](#password-reset)) |
| D6 | Immediate deletion with confirmation and re-authentication, no confirmation email ([Account deletion](#account-deletion)) |
| D7 | SES in sandbox, identity `stage.certlab.app`, sender `no-reply@stage.certlab.app`, verified test recipients only |
| D8 | Rate limits per IP and route ([Policy](#policy-decision-d8)) |
| D9 | Stage trusts only `https://stage.certlab.app`; the local Web UI never talks to stage |
