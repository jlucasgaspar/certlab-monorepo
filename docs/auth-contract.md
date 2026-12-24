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
| Session | Database sessions, 7 days, refreshed daily (D4); a password account gets one only after its email is confirmed (D3) |
| Rate limits | Per trusted IP and route pattern, in PostgreSQL (D8) |
| Admission | Open sign-up in stage (`AUTH_REQUIRE_INVITE=false`, D3); the single-use invite per email applies when the setting is `true`; OAuth never links automatically (D2) |
| Deletion | Immediate, confirmed and re-authenticated (D6) |
| Credentials | SSM `SecureString` per consumer |
| Rollout | Migrate between two tip checks, then apply and smoke; the routes arrive with auth off, and auth opens only in the activation pull request |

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
| `POST /auth/sign-up/email` | Better Auth | — | Create an account with email and password; with `AUTH_REQUIRE_INVITE=true`, only with a valid invite for that email ([Admission](#admission-in-stage)). Opens no session: it emails the confirmation link ([Email verification](#email-verification)) |
| `POST /auth/sign-in/email` | Better Auth | — | Sign in with email and password |
| `GET /auth/get-session` | Better Auth | Cookie | Read the current session |
| `POST /auth/sign-out` | Better Auth | Cookie | Revoke the current session |
| `POST /auth/request-password-reset` | Better Auth | — | Send a reset link, only to an account with a password ([Password reset](#password-reset)) |
| `GET /auth/reset-password/:token` | Better Auth | — | Link target: checks the token and redirects to the trusted reset page |
| `POST /auth/reset-password` | Better Auth | — | Set a new password with a token, only on an account that already has a password |
| `POST /auth/sign-in/social` | Better Auth | — | Start Google or GitHub sign-in. With `AUTH_REQUIRE_INVITE=true`, a first sign-in carries the invite ([Admission](#admission-in-stage)) |
| `GET /auth/callback/:providerId` | Better Auth | — | OAuth callback for `google` and `github`. Creates an account only with a provider-verified email and, with `AUTH_REQUIRE_INVITE=true`, a valid invite, never links to an existing account ([OAuth account linking](#oauth-account-linking)) |
| `POST /auth/delete-user` | Better Auth | Cookie | Delete the signed-in account, with explicit confirmation and re-authentication ([Account deletion](#account-deletion)) |
| `GET /auth/verify-email` | Better Auth | — | Link target: confirms the email of a password account once and redirects to the sign-in page, without a session ([Email verification](#email-verification)) |
| `POST /auth/send-verification-email` | Better Auth | — | Send the confirmation link again to a pending account; the same answer for any address ([Email verification](#email-verification)) |
| `GET /v1/me` | Application | Required | Minimal protected route: returns the authenticated user id |

`GET /v1/me` is an application route under `/v1`, documented in OpenAPI with its session requirement ([Session check](#session-check)).

### Session check

Application routes that need a user run a session check before the handler (`requireSession` in `apps/api/src/modules/auth/http/require-session.ts`):

- **Read.** It reads the session cookie with `auth.api.getSession`, the same rules as `GET /auth/get-session`: the signature is checked with the current secret, and a missing, invalid, expired or revoked session, or a cookie signed with a previous secret, is no session.
- **Rejection.** Without a session, it answers 401 `unauthorized` in the shared envelope and the handler never runs. A route that forbids an action to a signed-in user answers 403 `forbidden`.
- **Identity.** The handler receives only the user id (`userId`), which the request line also logs.
- **Cookie.** The `Set-Cookie` headers of the read pass on: the refreshed cookie of a session in use (D4), or the cleared cookie of a session that is gone.
- **OpenAPI.** The route lists the `sessionCookie` security scheme (the session cookie of the environment) and its 401 response.
- **Mount.** `GET /v1/me` and the CORS of `/v1/*` are registered only with `AUTH_ENABLED=true`; with `false`, a GET or a preflight answers the application 404.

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
  - OAuth errors without an `errorCallbackURL` go to `onAPIError.errorURL`, the trusted page `https://stage.certlab.app/auth/error` (the first trusted origin plus `/auth/error`), with the code in the `error` query parameter (for example `error=account_not_linked`). The library's own `/auth/error` page is not in the allowlist. Until the Web UI exists, the smoke reads the code from the `Location` header.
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
| Sign-up or sign-in | Sign-in creates a database session row and sets the cookie. A password sign-up opens no session, and a password sign-in answers 403 `EMAIL_NOT_VERIFIED` until the email is confirmed ([Email verification](#email-verification), D3). An OAuth sign-up or sign-in opens one at once: the provider verified the email. The short session of the library (`rememberMe: false`) is not offered: the option is set back to `true`, so every session follows D4 |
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
| Rate limiting | On, database storage | On, database storage | Code (never `NODE_ENV`) |
| Auth secret | Git-ignored local file | `/certlab/stage/auth/secret` | SSM |
| Google client ID and secret | Optional local OAuth app | `/certlab/stage/auth/google-client-id`, `/certlab/stage/auth/google-client-secret` | SSM |
| GitHub client ID and secret | Optional local OAuth app | `/certlab/stage/auth/github-client-id`, `/certlab/stage/auth/github-client-secret` | SSM |
| Database | Disposable PostgreSQL 18 | `/certlab/stage/database/runtime-url` | SSM ([Neon handoff](neon-stage-runbook.md#handoff-to-phase-14)) |
| Email transport | Test transport that keeps messages in memory | Resend, sender `no-reply@stage.certlab.app` (D7) | Terraform environment variable `EMAIL_FROM` for the sender; the API key in SSM, named by `RESEND_API_KEY_PARAMETER` |
| Admission (`AUTH_REQUIRE_INVITE`) | `true` by default; test fixtures for invites | `false`: open sign-up. With `true`, rows of the `stage_invite` table: email, token hash, expiry, consumption time (never the token) | Terraform environment variable; invites in the database, issued by the maintainer |

Tests never use stage values. A missing or empty required setting stops the Lambda at cold start with a log line that names the setting, never its value.

## Database transactions

Admission, reset and deletion rely on Better Auth running each flow in one database transaction. In 1.7.30 that holds only with a real transaction in the adapter and the driver:

- **Adapter.** `drizzleAdapter(db, { provider: 'pg', transaction: true })`. With the default `false`, every write commits as it runs and nothing rolls back.
- **Driver.** One with interactive transactions on the pooled endpoint: `drizzle-orm/node-postgres` with a `pg` pool, or `drizzle-orm/neon-serverless` with the `@neondatabase/serverless` pool (WebSocket). The tests use the same driver. `drizzle-orm/neon-http` is excluded: its `transaction()` throws.
- **Writes of the custom hooks.** The invite check and consumption (`user.create.before`), the reset veto (`verification.create.before`) and the deletion cleanup (`user.delete.before`) read and write through `getCurrentAdapter(ctx.context.adapter)` of `@better-auth/core/context`, never a separate Drizzle client, which would write outside the transaction.
- **Tests.** Atomicity tests run on a real PostgreSQL through the chosen driver, never a memory adapter. Each injects an error after the first write and checks that every write is gone; one runs with `transaction: false` and must fail.

## Password reset

Decision D5. Better Auth 1.7 issues a reset token for any user it finds by email and, when the user has no credential account, creates one on reset. That would let a reset add a password to an OAuth-only account, so both steps are limited to accounts that already have a password:

1. `POST /auth/request-password-reset` takes the email and a `redirectTo` on a trusted origin. A missing or empty `redirectTo` becomes the reset page, `/reset-password` on the first trusted origin, so the link always reaches it. It always answers `200` with the library's generic body, whether the account exists, has a password or not.
2. **Request check.** A `databaseHooks.verification.create.before` hook vetoes (returns `false` for) a `reset-password:` row whose user has no `credential` account. The library answers the same generic body and sends no email. For an account with a password, the API emails `https://api.stage.certlab.app/auth/reset-password/<token>?callbackURL=<redirectTo>`. The token is single use and expires after 1 hour.
3. Opening the link checks the token and redirects to `redirectTo` with the token, or with an error when it is invalid or expired. The stage reset page is `https://stage.certlab.app/reset-password` (phase 1.6); until then, the smoke reads the token from the redirect and calls step 4 directly.
4. **Consume check.** A `hooks.before` middleware on `POST /reset-password` rejects with `INVALID_TOKEN`, before the endpoint runs, when the user of the token has no `credential` account, so the library never creates one. It checks the token the endpoint uses: the body one, or the query one when the body one is missing or empty. Otherwise the new password replaces the old one and every session of the user is revoked. A used, expired or unknown token is rejected.
5. The link and the token never appear in logs, CI output or tickets. A failed send is logged with its error types only (`errorType` `EmailSendError` and the provider error type in `causeType`, such as `validation_error`), and the request still answers the generic body.

The [route rate limits](#policy-decision-d8) apply to steps 1 and 4.

**The email** (`src/infrastructure/email/reset-password.ts`, from the design system email kit approved on 2026-12-21):

- **Language.** From the `Accept-Language` of the request in step 1: the supported language of the highest quality, the first one on a tie, where any Portuguese range (`pt`, `pt-PT`) gives `pt-BR`; `en` with no header, no supported language or a wildcard that outranks them, so `en,pt-BR;q=0.5` gives `en`. The HTTP responses stay those of Better Auth. Subjects: `Redefina sua senha da CertLab` and `Reset your CertLab password`.
- **Parts.** HTML and plain text. The button and the fallback link carry the same link. Both parts state the 1-hour validity and the single use, that every session ends after the change, and what to do without a request.
- **Look.** No images, tracking or remote content other than the fonts. Bricolage Grotesque, Instrument Sans and DM Mono load through `@font-face` from `/fonts` on the first trusted origin (`https://stage.certlab.app/fonts/` in stage), which the Web UI serves from phase 1.6. Until then, and in clients without web fonts, the system stack applies with the same layout.
- **Tests.** `test/reset-password-email.test.ts` compares both parts with copies of the approved previews; `test/password-reset.database.test.ts` runs the flow on PostgreSQL with the memory transport.

## Email verification

Decision D3 (LAB-74). A password account proves that it owns its email before it gets a session. Google and GitHub accounts are unaffected: the provider verified the email ([OAuth providers](#oauth-providers)).

1. **Sign-up.** `POST /auth/sign-up/email` creates the account with `emailVerified: false`, sets no cookie and answers `200` with the library's generic body (`{ user }`). That body is the same when the email already has an account or the [admission](#admission-in-stage) refuses it, so the answer never tells whether an address has an account; then no account is created and no email is sent. A missing or empty `callbackURL` becomes the sign-in page, `/sign-in` on the first trusted origin; an absolute one must be on a trusted origin (`403 INVALID_CALLBACK_URL`).
2. **The link.** The API emails `https://api.stage.certlab.app/auth/verify-email?token=<token>&callbackURL=<callbackURL>`. The token is a JWT that Better Auth signs with the auth secret, with the email and the user id, valid for 1 hour (`emailVerification.expiresIn`).
3. **Confirmation.** Opening the link confirms that account only and redirects to `callbackURL`, with no session (`autoSignInAfterVerification: false`). The person then signs in with email and password.
4. **Single use.** Better Auth 1.7.30 accepts a valid token again after the confirmation. A `hooks.before` check on `GET /verify-email` (`src/modules/auth/rules/email-verification.ts`) verifies the token, then confirms the email in one conditional update that only a pending account matches, so every link works once, even when it is opened twice at the same time. A used, invalid or forged token redirects to `callbackURL` with `error=INVALID_TOKEN`, an expired one with `error=TOKEN_EXPIRED`, and the email stays as it was. A destination off the trusted origins, or a relative one to another host such as `//host`, answers `403 INVALID_CALLBACK_URL` before the email changes.
5. **Pending sign-in.** `POST /auth/sign-in/email` with the right password answers `403 EMAIL_NOT_VERIFIED` and sends nothing (`sendOnSignIn: false`).
6. **Resend.** `POST /auth/send-verification-email` with `{ email, callbackURL? }` sends a new link to a pending account. It answers `200 { status: true }` for any address, with or without a session cookie, after at least 500 ms, and sends nothing to an unknown or confirmed one. The limit is 3 per IP in 15 minutes ([Policy](#policy-decision-d8)); above it, `429 rate_limited` with `Retry-After`.
7. **Failures.** A failed send at sign-up or at a resend keeps the account pending and the answer unchanged, and only the error types are logged; a later resend recovers it. The link and the token never appear in logs, CI output or tickets. In stage, Resend delivers the link to any address ([Email transport](#email-transport-decision-d7)).

**The email** (`src/infrastructure/email/verify-email.ts`, from `verify-email.json` of the design system email kit): the layout, the language rule and the fonts of the [reset email](#password-reset). Subjects: `Confirme seu e-mail na CertLab` and `Confirm your CertLab email`. Both parts state the 1-hour validity, the single use and that the person signs in afterwards.

**Tests.** `test/email-verification.database.test.ts` runs the flow on PostgreSQL with the memory transport; `test/verify-email.test.ts` compares both parts with copies of the approved previews.

## Account deletion

Decision D6. Better Auth 1.7 accepts `POST /auth/delete-user` without a password when the session is fresh (`freshAge`), and it does not delete `verification` rows. The application adds these rules with hooks:

- **Immediate.** A valid request deletes the auth data at once. No confirmation email: `sendDeleteAccountVerification` is not configured, the `token` body field is rejected with `INVALID_TOKEN` and `GET /auth/delete-user/callback` is not in the route matrix.
- **Explicit confirmation.** The body carries `"confirm": true`. Without it, the request is rejected and the account stays.
- **Re-authentication, on the server.** A `hooks.before` middleware on `/delete-user` reads the session and the user's accounts before the endpoint runs:
  - An account with a password must send its current password, even on a fresh session. A wrong one keeps the library code `INVALID_PASSWORD`.
  - An OAuth-only account must sign in again with its provider right before: only a session created in the last 5 minutes (`session.createdAt`) passes, independent of `freshAge`.
- **Responses.** Rejections are `400` Better Auth-class responses with a stable upper-case `code`: `DELETE_CONFIRMATION_REQUIRED`, `PASSWORD_REQUIRED` or `REAUTHENTICATION_REQUIRED`. Without a session, the library answers `401` `UNAUTHORIZED`. A deletion answers `200` `{ "success": true, "message": "User deleted" }` and clears the session cookie; the Web UI then treats the person as signed out.
- **One transaction.** The library deletes the `user` row, its `account` rows and its `session` rows in one transaction, then clears the cookie. A `databaseHooks.user.delete.before` hook runs inside that transaction, before those deletes, and deletes every `verification` row whose `value` is the user id (such as pending reset tokens), through `getCurrentAdapter` ([Database transactions](#database-transactions)).
  - If the cleanup fails, the hook throws and the transaction rolls back: the account stays whole and the request can be repeated with the same session.
  - The hook never returns `false`, which would skip the deletion without an error. The after-commit `afterDelete` callback is not used for cleanup.
- **Out of scope.** Data outside the auth tables follows the privacy work of phase 1.5 and phase 3. After a deletion these stay:
  - the consumed `stage_invite` row of the email (email, token hash, expiry, consumption time);
  - the `rate_limit` rows, keyed by client IP and route, never by user;
  - request log lines with the opaque `userId` and the request ID, kept by the log retention;
  - database backups of the stage branch;
  - learning data, from phase 3.

## OAuth providers

Decision D1. Each provider uses the redirect flow of Better Auth and ends in the same database session as email sign-in.

1. **Start.** `POST /auth/sign-in/social` with `provider` and the return destinations ([Origins](#origins)). With `AUTH_REQUIRE_INVITE=true`, a first sign-in also sends the invite ([Admission](#admission-in-stage)). It answers `200` `{ url, redirect: true }` with `Location` set to the provider, and a signed state cookie `<prefix>.state` (5 minutes). The state (PKCE verifier, destinations, invite hash) is a `verification` row that expires after 10 minutes.
2. **Callback.** `GET /auth/callback/<provider>`, the URL registered in the provider app. It needs the state row and the cookie of the browser that started the flow, deletes the row, and exchanges the code on the server. On success it sets the session cookie and redirects to `callbackURL` (`newUserCallbackURL` on a first sign-in).
3. **Redirect flow only.** The ID token sign-in of the library (an `idToken` body) is off and answers `404` `ID_TOKEN_NOT_SUPPORTED`, so every account creation passes the callback admission.

| Provider | Scopes | Email used |
|---|---|---|
| Google (LAB-59) | `openid email profile` (library default) | The ID token `email`, with `email_verified` as the verified flag |
| GitHub (LAB-60) | `user:email` only. The public profile (`GET /user`) needs no scope, so the library default `read:user` is not requested | The public profile email, or else the primary address of `GET /user/emails`, with that list's `verified` flag |

**GitHub email.** Most GitHub accounts keep their address private, so `GET /user` returns no email. `user:email` lets `GET /user/emails` return private addresses too:

- **Private address.** The primary address is used, with its `verified` flag.
- **Unverified address.** A new user is refused with `SIGN_UP_NOT_ALLOWED`. An address the list cannot confirm counts as unverified: when `GET /user/emails` fails, a public address is used but never verified.
- **No address.** With no public address and an empty or unavailable list, the callback answers `email_not_found` and creates nothing.

**Failures** redirect to the `errorCallbackURL` of the start, or to the error page of [Origins](#origins), with the code in `error`. A failure before the user transaction commits creates no user, account or session, and leaves an invite unconsumed. A failure of the session creation after that commit keeps the user, the account and the consumed invite.

| `error` | When |
|---|---|
| `access_denied` | The person cancelled at the provider (the provider's own code passes through) |
| `state_not_found`, `state_mismatch` | No state, an unknown or expired one, or a callback without the state cookie of the browser that started |
| `invalid_code` | The provider refused the code exchange |
| `email_not_found` | The provider returned no email |
| `account_not_linked` | The email belongs to an existing account ([OAuth account linking](#oauth-account-linking)) |
| `SIGN_UP_NOT_ALLOWED` | A new user without a verified email, or, with `AUTH_REQUIRE_INVITE=true`, without a valid invite ([Admission](#admission-in-stage)) |
| `unable_to_create_user` | The user transaction failed and rolled back |

The tests replace `fetch` with simulated providers, so no test reaches a provider. The real sign-in is part of the stage smoke (LAB-64).

## OAuth account linking

Decision D2. A Google or GitHub sign-in never links automatically to an existing account with the same email, even when the provider verified the email. The person signs in with the original method.

- Configuration: `account.accountLinking.enabled: false` and no `trustedProviders`. Better Auth 1.7 rejects the sign-in and redirects to the error callback URL (or `onAPIError.errorURL`, see [Origins](#origins)) with `error=account_not_linked`, which clients map to a message pointing to the original method.
- The existing account is unchanged and no `account` row is added. Linking a provider from a signed-in session (`linkSocial`) is not in the route matrix.

## Admission in stage

**Stage sign-up is open.** The maintainer chose to let anyone create an account in stage, as in production, without an invite. `AUTH_REQUIRE_INVITE` is `false` in stage:

- Email sign-up creates a pending account, which gets a session only after it confirms its email ([Email verification](#email-verification), D3). An OAuth first sign-in creates the account only when the provider reported the email as verified; any other path that creates a user is refused with `SIGN_UP_NOT_ALLOWED`.
- Resend delivers the confirmation link to any address, so whoever controls a mailbox can confirm an account ([Email transport](#email-transport-decision-d7)). Accepted risk: stage holds accounts before the privacy notice of phase 1.5.
- The invite admission below stays in the code and runs when `AUTH_REQUIRE_INVITE` is `true` (the default outside stage). Turning it back on is a pull request that sets the stage value to `"true"` and, in the same pull request, the expected `AUTH_REQUIRE_INVITE` of `auth_is_off_by_default` (`infra/envs/stage/tests/auth-settings.tftest.hcl`) to `"true"`.

With invites on, a server-side admission proof that the maintainer issues limits sign-up, since a list of addresses would check only what a person types:

- **Invite.** The maintainer issues one invite per tester with a maintainer-only command that runs outside the Lambda, with a maintainer database credential ([api.md](api.md#stage-invites)).
  - The command takes the email, generates a random 32-byte token, prints it once for the maintainer to hand over privately, and stores a `stage_invite` row: the lower-cased email, the SHA-256 hash of the token, an expiry (7 days) and an empty consumption time.
  - The token is never stored, written in the repository, tickets, CI output or logs.
  - The runtime role reads invites and sets the consumption time only; it cannot create one.
- **Where the proof travels.** Email sign-up sends the token in the `X-Certlab-Invite` header of `POST /auth/sign-up/email`. A first OAuth sign-in sends it in the same header of `POST /auth/sign-in/social`; a `hooks.before` middleware hashes it and stores the hash with `addOAuthServerContext`, the server-trusted part of the OAuth state, so it reaches the callback. The client-controlled `additionalData` is never read for admission.
- **Check and consumption, in the user transaction.** A `databaseHooks.user.create.before` hook runs in the transaction that creates the user, on both paths. It accepts only when:
  - the invite hash matches a row with the same email as the new user, not expired and not consumed;
  - on the OAuth path, the provider reported the email as verified.

  It consumes the row in the same transaction with a conditional update (consumption time still empty, one row affected), so two concurrent sign-ups cannot use one invite and a later failure rolls the consumption back. Both writes use the transaction-bound adapter ([Database transactions](#database-transactions)). Otherwise it throws a Better Auth `APIError` 403 with `SIGN_UP_NOT_ALLOWED`; on the OAuth path the callback redirects to the error URL with that code.
- Signing in to an existing account is unaffected. An unused invite expires, or the maintainer deletes it. Removing an existing tester means deleting the account.

## Rate limits

### Layers

| Layer | Scope | Response |
|---|---|---|
| API Gateway stage throttling | Every route, at the stage rate and burst of [stage-api-deploy.md](stage-api-deploy.md#logs-throttling-and-routes) | API Gateway 429 with its own body (`{"message": ...}`), no `Retry-After`, no request ID, no log line |
| Better Auth limiter | The `/auth/*` routes of the matrix, per rule below | 429 rewritten to the envelope (`rate_limited`, `Retry-After`, `X-Request-ID`) |
| Application limiter | Application routes, when one needs a rule | 429 `rate_limited`, through the shared error helper |

**Which layer answered a 429.** The envelope with `rate_limited` and an `X-Request-ID` header comes from the Lambda (Better Auth limiter). A 429 without both comes from API Gateway throttling, which never reaches the Lambda.

### Policy (decision D8)

Each rule counts accepted requests per trusted client IP and route pattern. The code is `src/modules/auth/rules/rate-limits.ts` (`authRateLimitPolicy`); every rule has a test in `test/auth-rate-limits.database.test.ts`.

| Route | Key | Limit | Window | Layer | Response at the limit |
|---|---|---|---|---|---|
| `POST /auth/sign-in/email` | `<ip>\|/sign-in/email` | 5 | 60 s | Better Auth limiter | 429 `rate_limited` with `Retry-After` |
| `POST /auth/sign-up/email` | `<ip>\|/sign-up/email` | 5 | 10 min | Better Auth limiter | Same |
| `GET /auth/get-session`, `POST /auth/sign-out` | `<ip>\|<path>` | 100 | 10 s (the library default) | Better Auth limiter | Same |
| `POST /auth/request-password-reset` (not exposed yet) | `<ip>\|/request-password-reset` | 3 | 15 min | Better Auth limiter | Same |
| `POST /auth/reset-password` (not exposed yet) | `<ip>\|/reset-password` | 5 | 15 min | Better Auth limiter | Same |
| `GET /auth/reset-password/:token` (not exposed yet) | `<ip>\|/reset-password/:token` | 100 | 10 s (default) | Better Auth limiter | Same |
| `POST /auth/delete-user` | `<ip>\|/delete-user` | 3 | 10 min | Better Auth limiter | Same |
| `POST /auth/send-verification-email` | `<ip>\|/send-verification-email` | 3 | 15 min | Better Auth limiter | Same |
| `GET /auth/verify-email` | `<ip>\|/verify-email` | 100 | 10 s (default) | Better Auth limiter | Same |
| `POST /auth/sign-in/social` (not exposed yet) | `<ip>\|/sign-in/social` | 10 | 60 s | Better Auth limiter | Same |
| `GET /auth/callback/:providerId` (not exposed yet) | `<ip>\|/callback/:providerId` | 10 | 60 s | Better Auth limiter | Same |
| Any request to `/auth/*` without a trusted IP | None (never counted) | — | — | Mount, before the handler | 500 `internal_error` |
| Any route, all clients together | None | Stage rate and burst | — | API Gateway | API Gateway 429 |

`<ip>` is the trusted client IP as Better Auth normalizes it (IPv6 grouped by `/64`).

- **New routes.** Every row of the route matrix needs an entry in `authRateLimitPolicy`, with its own rule or the default; a test fails while one is missing. A path without an entry answers 500 instead of being counted by its concrete path.

- **Enabled explicitly.** Better Auth turns its limiter on only when `NODE_ENV` is `production`, so the configuration sets `rateLimit.enabled: true`.
- **Window.** As in Better Auth 1.7, the counter keeps `count` and `lastRequest` (the last accepted request). At the limit, requests are rejected until a full window has passed since `lastRequest`, and the next one restarts the counter at 1. A rejected request changes nothing. `Retry-After` is the time left until `lastRequest` plus the window when the refusal reads it, in whole seconds rounded up and at least 1.
- **Shared counter.** The counters live in the `rate_limit` table of the same PostgreSQL ([api.md](api.md#database)), shared by every Lambda instance and cold start.
- **Key without the concrete path.** `rateLimit.customStorage` (the `consume(key, rule)` interface) replaces the concrete path of the `<ip>|<path>` key with the route-matrix pattern (for example `/reset-password/:token`), so no token is stored, and checks and increments in one conditional statement.
- **Key source.** The Lambda entry point drops any incoming `x-certlab-client-ip` header and sets it from `requestContext.http.sourceIp` (payload 2.0); the local server uses the socket address. Better Auth reads only that header (`advanced.ipAddress.ipAddressHeaders`); `X-Forwarded-For` is never trusted. A proxy in front of API Gateway would need a new decision.
- **Missing or invalid IP.** Rejected before the handler with 500 `internal_error`, logging the reason, never the value; otherwise Better Auth would use one shared `no-trusted-ip` bucket where one client blocks everyone.
- **IPv6.** Addresses are grouped by `/64`, the library default.
- **Fail closed.** When the counter cannot be read or written, the auth request answers 500 `internal_error` and logs only `errorType`.
- **Logs.** A rejected request logs its line with status 429. The key (the IP) and the email are never logged.
- **Per account.** Only per-IP limits for now. Per-account limits and lockout belong to the hardening before public production ([design.md §8](design.md#8-security-baseline)).

## Email transport (decision D7)

- [Resend](https://resend.com), through its HTTP API, for the confirmation, the resend and the password reset of stage. The domain is verified in Resend, so any mailbox receives them: there is no list of recipients.
- Domain `stage.certlab.app`. The maintainer creates the records that Resend shows for it (DKIM, and the MX and SPF records of its return-path subdomain) by hand on Cloudflare, DNS only ([design.md §6.1](design.md#61-domain)).
- Sender `no-reply@stage.certlab.app`. Test addresses are never written in the repository or in tickets.
- The API key has sending access only, restricted to the domain. It lives in SSM `/certlab/stage/auth/resend-api-key` (`SecureString`), named by `RESEND_API_KEY_PARAMETER`, never in Git, the Terraform state, the logs or Postman. The Lambda reads it at cold start with the other secrets when `AUTH_ENABLED` is `true`; a missing one stops the cold start with the setting name only.
- The Lambda reads the sender from `EMAIL_FROM` at cold start when `AUTH_ENABLED` is `true`; a missing or invalid value stops the cold start with the setting name only.
- A failed send keeps only its type: the Resend error `name` (such as `validation_error` or `rate_limit_exceeded`), `HTTP<status>` when the answer has none, or the network error (`TimeoutError` after 5 s). Never its text, which can name the recipient.
- Resend receives the recipient address and the message, link included, of each send: it is a recipient of personal data for the inventory of phase 1.5 ([External services inventory](repository-security.md#external-services-inventory)).
- During the change from SES, the execution role keeps `ses:SendEmail` (`SendAuthEmail`) so a revert can still send. The pull request that closes LAB-78 removes it once the maintainer has validated Resend in stage.
  - A revert to SES restores `apps/api/package.json` and `pnpm-lock.yaml` with the transport code, since the SES transport imports `@aws-sdk/client-sesv2`. It keeps `SendAuthEmail` and the current infrastructure.
  - The revert covers only part of the accounts: SES in sandbox sends only to verified test recipients, so an account created with another mailbox while Resend was on gets no new email. It cannot confirm after its link expires, and it cannot reset its password, until Resend is back.
- Tests use a transport that keeps messages in memory and assert that no message, recipient or credential reaches the logs. The local server uses the same memory transport and sends nothing.
- Setup, controlled send and diagnosis: [`commands/stage-auth-email.md`](../commands/stage-auth-email.md).

## Credentials per consumer

| Consumer | Reads | Never reads |
|---|---|---|
| Stage Lambda (execution role `stage-certlab-api`) | `/certlab/stage/database/runtime-url` and `/certlab/stage/auth/*` (`ssm:GetParameter` on those ARNs; the AWS managed key `aws/ssm` decrypts them) and until LAB-78 closes, `ses:SendEmail` on the stage identity from the stage sender, kept for a revert. The Resend API key is one of the `/certlab/stage/auth/*` parameters | `migration-url` |
| Migration step in CI (OIDC role, Environment `stage`) | `/certlab/stage/database/migration-url` | `runtime-url`, `/certlab/stage/auth/*` |
| Agents | Nothing secret. AWS reads with the `certlab-stage-read` profile only, whose inline deny blocks the decryption of every `SecureString` ([stage-bootstrap.md](stage-bootstrap.md#no-secret-values-for-the-read-profile)); database metadata through `certlab_readonly`, which reads no row ([Read-only metadata role](neon-stage-runbook.md#read-only-metadata-role)) | Every value above |

- Database roles follow the [Neon handoff](neon-stage-runbook.md#handoff-to-phase-14): `certlab_app` on the pooled endpoint for the runtime, `certlab_migrator` on the direct endpoint for migrations.
- Google and GitHub each get a stage OAuth app with the callback `https://api.stage.certlab.app/auth/callback/google` or `.../callback/github`. Production gets its own apps in phase 3.
- The execution role is console managed ([stage-api-deploy.md](stage-api-deploy.md#execution-role-and-bootstrap)): a new permission goes first through a reviewed pull request, then the maintainer applies it in the console, then CI applies the rest. The same order holds for widening the CI role ([Expanding the permissions](github-oidc-runbook.md#expanding-the-permissions)).

## Rollout in stage

Run it with [`commands/stage-auth-rollout.md`](../commands/stage-auth-rollout.md). The rules in force:

- Every merge to `main` runs `Stage Terraform` one at a time: build, plan and guard, tip check, migrate, tip check, apply, smoke. The migration is the first write, and migrations are additive.
- A routes pull request adds `ANY /auth/{proxy+}`, `GET /v1/me` and `OPTIONS /v1/me` beside `GET /health`, each Lambda permission limited to its route by `source_arn`, with `AUTH_ENABLED` still `false`. The activation pull request then sets it to `true` ([Exposure point](../commands/stage-auth-rollout.md#exposure-point)).
- Turn auth off with `AUTH_ENABLED=false` in a pull request; the routes stay. Never revert the routes pull request: the plan guard blocks the route deletion.
- Rotate the auth secret in SSM, then raise `AUTH_SECRET_VERSION` in a pull request, so every execution environment reads the new value.

### Order of a deploy

The seven steps and what happens after a partial run: [Order of a deploy](../commands/stage-auth-rollout.md#order-of-a-deploy).

### What blocks exposure

The activation pull request turns auth on only when every gate holds, each with evidence in its ticket: [What blocks exposure](../commands/stage-auth-rollout.md#what-blocks-exposure).

### Roll back

Code, exposure, credentials, and resume after a manual shutdown: [Roll back](../commands/stage-auth-rollout.md#roll-back).

## Product decisions

Approved by the maintainer. A change goes through the ticket it affects and an update of this page. Every other rule on this page is technical and changes with a reviewed pull request.

| ID | Decision |
|---|---|
| D1 | OAuth with Google and GitHub; Sign in with Apple in phase 3 |
| D2 | Never link an OAuth sign-in to an existing email automatically ([OAuth account linking](#oauth-account-linking)) |
| D3 | A password account confirms its email with a single-use link, valid for 1 hour, before it gets a session; the resend is limited ([Email verification](#email-verification)). Stage sign-up is open (`AUTH_REQUIRE_INVITE=false`), as an exception accepted by the maintainer before the privacy notice of phase 1.5 ([Admission in stage](#admission-in-stage)). Any mailbox can confirm a stage account, since Resend delivers to any address (D7) |
| D4 | Sessions last 7 days, refreshed once a day of use, no cookie cache |
| D5 | Reset token valid 1 hour, single use; a reset revokes every session ([Password reset](#password-reset)) |
| D6 | Immediate deletion with confirmation and re-authentication, no confirmation email ([Account deletion](#account-deletion)) |
| D7 | Resend, domain `stage.certlab.app`, sender `no-reply@stage.certlab.app`, any recipient; a sending-only API key in SSM ([Email transport](#email-transport-decision-d7)) |
| D8 | Rate limits per IP and route ([Policy](#policy-decision-d8)) |
| D9 | Stage trusts only `https://stage.certlab.app`; the local Web UI never talks to stage |
