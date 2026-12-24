# @certlab/api

Hono API of Certlab. One portable application (`src/app.ts`) is exposed through thin entry points: a Node server for local development (`src/node-server.ts`) and an AWS Lambda handler for an API Gateway HTTP API (`src/lambda.ts`). The application and its routes never import an adapter. See [ADR-0003](adr/0003-backend-typescript-hono.md). [Module layout](#module-layout) shows where each responsibility lives and where new code goes.

Short file paths in this guide, such as `src/app.ts`, `scripts/` or `test/`, are relative to `apps/api/` ([map](../apps/api/CONTEXT.md)); paths that start with `apps/` or `docs/` are relative to the repository root.

With auth off (`AUTH_ENABLED` unset or `false`, the default), the API needs no AWS credentials, Neon or database variables. Auth, which needs a database and a secret, is described in [Authentication](#authentication).

## Run locally

From the repository root, after `pnpm install --frozen-lockfile`:

```sh
pnpm --filter @certlab/api dev
```

The server listens on `http://localhost:3000` and restarts on changes. Set `PORT` to use another port. If the port is taken, startup fails with the `EADDRINUSE` error instead of hanging.

## Lambda package

```sh
pnpm --filter @certlab/api package:lambda
```

`scripts/package-lambda.mjs` bundles `src/lambda.ts` with esbuild (ESM, target `node26`, one file) into `dist/lambda-package/index.mjs` and writes `dist/lambda-package/lambda.zip`. The zip is deterministic: one stored entry, fixed timestamp and permissions, so the same commit and locked dependencies produce the same SHA-256, which the script prints. The `Stage Terraform` workflow builds it before the plan and Terraform uploads it with `filename` and `source_code_hash`. The zip is never committed. The Lambda handler is `index.handler`. See [docs/stage-api-deploy.md](stage-api-deploy.md).

## `GET /health`

Liveness check. It verifies that the process answers and nothing else; it checks no dependency and sits outside the `/v1` business routes.

```sh
curl -i http://localhost:3000/health
```

```http
HTTP/1.1 200 OK
content-type: application/json

{"status":"ok"}
```

## Request id and logs

Every response, including errors and 404s, carries an `X-Request-ID` header (header names are case-insensitive). A valid incoming value (up to 255 characters of letters, digits, `-`, `_` and `=`) is kept; otherwise the API generates a UUID, different for each call. The id comes from Hono's `hono/request-id` middleware, registered in `src/app.ts`, so Node and Lambda behave the same.

The API logs with [pino](https://getpino.io): one JSON object per line on stdout, with no transport and no worker thread, so it works in the single file Lambda bundle and in CloudWatch Logs. After each response it writes one `request completed` line (`src/infrastructure/http/request-logging.ts`):

```json
{"level":"info","time":"2026-12-03T12:00:00.000Z","requestId":"5c5896f6-7408-425f-b8f9-f03cd0333b97","apiGatewayRequestId":"abc=","lambdaRequestId":"6d9f…","method":"GET","route":"/health","status":200,"durationMs":0.685,"msg":"request completed"}
```

- `requestId` is the value of the `X-Request-ID` response header. Handlers can log through `c.get('logger')` to emit more lines bound to the same id.
- `level` is `info` below 400, `warn` for 4xx and `error` for 5xx. The default level is `info`; set `LOG_LEVEL` (for example `silent` or `debug`) to change it.
- `route` is the registered route pattern (`/items/:id`), or `unmatched` when no route matched, never the request path. Only the fields above are logged: never headers (`Authorization`, `Cookie`, `Set-Cookie`), the query string or the body.
- In the Lambda adapter (`src/lambda.ts`), `apiGatewayRequestId` and `lambdaRequestId` carry the API Gateway request id and the Lambda invocation id when the event has them. Values with unexpected characters are dropped.
- A thrown `HTTPException` with a 4xx status keeps its status and logs at `warn`. Any other thrown error becomes a `500` with the generic `internal_error` envelope; its log line adds only `errorType` (the error class name), never the message or stack.
- Behind the session check (`GET /v1/me`), the line adds `userId`, the opaque user id, never the email or the session token.

Locally, the lines go to the terminal that runs `pnpm --filter @certlab/api dev`. In stage they go to the CloudWatch log group of the function. The tests keep them quiet with `LOG_LEVEL=silent`.

## Errors

Every error produced by the application uses one envelope, defined in `@certlab/contracts/errors`:

```json
{ "error": { "code": "not_found", "message": "The requested resource was not found." } }
```

- A path that matches no route answers `404` through the Hono not-found handler.
- A handler or middleware that throws `HTTPException` with a 4xx status gets that status back with a fixed code (`src/infrastructure/http/errors.ts`):

  | Status        | `code`              |
  | ------------- | ------------------- |
  | 400           | `bad_request`       |
  | 401           | `unauthorized`      |
  | 403           | `forbidden`         |
  | 404           | `not_found`         |
  | 409           | `conflict`          |
  | 413           | `payload_too_large` |
  | 422           | `unprocessable`     |
  | 429           | `rate_limited`      |
  | any other 4xx | `request_failed`    |

  The message of the exception and the body of its custom response never reach the client or the logs. Of its custom headers, only `WWW-Authenticate` on a `401`, `Allow` on a `405` and `Retry-After` on a `429` are kept. The handler only keeps these headers: code that throws a `405` sets `Allow` to the methods the resource supports (RFC 9110 §15.5.6).

- An input that fails the Zod schema of an OpenAPI route answers `400` with code `validation_failed`. `details.issues` lists only the path and the Zod issue code of each failure, never the submitted value. It holds at most the first 20 issues, so fixing the reported inputs can reveal more. Each path segment is checked against the schema of the failing input at that position: a key stays only where an object declares it and an index only inside an array or a tuple. Any other segment, such as a record key the caller sent, becomes `*`, even when the same name is a field elsewhere. A schema whose issue paths cannot be predicted (a refinement, a transform, an intersection, a custom type) hides the path from its position on, even when another branch declares the segment. Each route gets a validation hook bound to its own request schemas: define routes on an `OpenAPIHono` wrapped with `withValidationHooks` (`src/infrastructure/http/validation.ts`), as `createApp` and `createHealthRoutes` do. A route of a sub-app without it falls back to a default hook that hides every segment. A body that is not valid JSON answers `400` `bad_request`. On a route whose body has a schema, a request whose `Content-Type` matches none of the declared media types (for example `text/plain` on a JSON route) answers `415` with code `request_failed`: fix the header, not the body.
- Any other thrown error, a 5xx `HTTPException` included, answers `500` with code `internal_error` and a generic, localized message.
- The codes are defined once in `@certlab/contracts/errors` (`errorCodes`). The API has one message per code in each language, and the typecheck fails when the two lists diverge. A flow that needs its own code adds it to the contract in the ticket of that flow.
- `code` is stable and the same in every language. Clients branch on `code`, never on `message`.
- `message` follows the `Accept-Language` request header (`en` or `pt-BR`) and `Content-Language` states the language delivered. A missing header, or one without a supported language, falls back to `en`. The wildcard `*` selects `en` unless an explicit supported language has a higher quality.

```sh
curl -i -H 'Accept-Language: pt-BR' http://localhost:3000/does-not-exist
```

The negotiation lives in `src/infrastructure/http/language.ts` and the response builder in `src/infrastructure/http/errors.ts`, so other application errors can reuse them.

## OpenAPI and Swagger UI

The OpenAPI 3.1 document is generated from the route definitions and the Zod schemas of `@certlab/contracts`. The local server serves it, with Swagger UI, in development only:

- Swagger UI: <http://localhost:3000/docs>
- OpenAPI document: <http://localhost:3000/openapi.json>

The Lambda entry point does not serve them. The 404 documented on `GET /health` describes the Hono not-found behavior for any unknown route; `/health` itself never returns it.

## Authentication

[Better Auth](https://www.better-auth.com) 1.7.30 (pinned) answers under `/auth/*`, outside `/v1`, with the policy of [docs/auth-contract.md](auth-contract.md). Phase 1.4 enables email and password only (LAB-54). The setup is in `src/modules/auth/`: `better-auth/auth.ts` (Better Auth options), `http/routes.ts` (mount, allowlist and CORS), `http/require-session.ts` (session check of application routes such as `GET /v1/me` in `src/modules/me/`), and in `rules/`: `admission.ts` (stage invites), `deletion.ts` (confirmation, re-authentication and cleanup of account deletion), `password-reset.ts` (the reset rules of D5 and the sender of its email, LAB-58) and `email-verification.ts` (the single-use confirmation link of D3 and the sender of its email, LAB-74); `settings.ts` and `runtime.ts` handle startup. [Module layout](#module-layout) maps every folder.

### Routes and responses

The mount is an explicit allowlist. Only these rows reach Better Auth; any other method or path under `/auth/*` answers the application `404` (`not_found`, localized) without invoking it. `disabledPaths` lists the unused library paths as a second layer, and `test/auth-routes.test.ts` fails when a library upgrade adds a path that is neither enabled nor listed.

| Route | Success | Better Auth errors (`{ code, message }`, English) |
| --- | --- | --- |
| `POST /auth/sign-up/email` | `200`, `{ user }`, no session: emails the confirmation link ([Email verification](auth-contract.md#email-verification)). The same body when the email already has an account or, with `AUTH_REQUIRE_INVITE=true`, has no valid invite, and then nothing is created or sent | `422 FAILED_TO_CREATE_USER`, `400 PASSWORD_TOO_SHORT`, `400 PASSWORD_TOO_LONG`, `400 INVALID_EMAIL`, `403 INVALID_ORIGIN` |
| `POST /auth/sign-in/email` | `200`, session cookie, `{ redirect, user }` | `403 EMAIL_NOT_VERIFIED` (right password, email not confirmed; nothing is sent), `401 INVALID_EMAIL_OR_PASSWORD` (also for an unknown email), `400 INVALID_EMAIL`, `403 INVALID_ORIGIN` |
| `GET /auth/get-session` | `200`, `{ session, user }` (no `session.token`), or `null` without a valid session | none: an invalid, expired, revoked or wrongly signed cookie answers `null` |
| `POST /auth/sign-out` | `200`, `{ success: true }`, clears the cookie | `403 INVALID_ORIGIN`, `403 MISSING_OR_NULL_ORIGIN`, `500` with an empty body when the session row cannot be deleted (the cookie is kept) |
| `POST /auth/request-password-reset` | `200`, `{ status: true, message }`, the same for any address; emails the link only to an account with a password. Without `redirectTo`, the link leads to `/reset-password` on the first trusted origin | `403 INVALID_REDIRECT_URL` (`redirectTo` off the trusted origins), `400 VALIDATION_ERROR` |
| `GET /auth/reset-password/:token` | `302` to `callbackURL?token=<token>` | `302` to `callbackURL?error=INVALID_TOKEN` (unknown or expired token), `403 INVALID_CALLBACK_URL` |
| `POST /auth/reset-password` | `200`, `{ status: true }`, revokes every session | `400 INVALID_TOKEN` (unknown, expired or used token, or an account without a password), `400 PASSWORD_TOO_SHORT`, `400 PASSWORD_TOO_LONG` |
| `GET /auth/verify-email` | `302` to `callbackURL` (the sign-in page by default), no session; the email is confirmed | `302` to `callbackURL?error=INVALID_TOKEN` (used, invalid or forged token) or `?error=TOKEN_EXPIRED` (over 1 hour), `403 INVALID_CALLBACK_URL` |
| `POST /auth/send-verification-email` | `200`, `{ status: true }`, the same for any address; emails a new link only to a pending account | `429 rate_limited`, `400 VALIDATION_ERROR` |

- These responses are Better Auth's and are not in the Certlab OpenAPI document. Their `message` is always English and ignores `Accept-Language`; clients map the stable upper-case `code` to their own translation keys. The application responses of `/auth/*` (its `404` and a `500` from an exception that escapes the handler) use the shared envelope and localization ([Errors](#errors)).
- A failure that Better Auth handles itself, such as a database error, answers `500` with an empty body.
- The session token stays in the signed `HttpOnly` cookie only. Better Auth 1.7.30 also puts it in these bodies (`token`, and `session.token` of get-session); the mount removes that field from a successful JSON body and keeps the rest, the status and the headers ([docs/auth-contract.md](auth-contract.md), "Session token only in the cookie"). Without the bearer plugin, which is off, the unsigned token opens no session: `test/auth.database.test.ts` checks the three bodies and that the token, as a cookie or as an `Authorization: Bearer` header, gets no session.
- Cookie-bearing mutations need a trusted `Origin`, and sign-up and sign-in reject an untrusted one. The mount checks this before the handler against `AUTH_TRUSTED_ORIGINS` only, without the library's own `baseURL` and its `Referer` fallback. An absolute `callbackURL` (and the other return destinations) must be on those origins too: `403 INVALID_CALLBACK_URL` before any session changes. An allowed destination with a Unicode path is passed on percent-encoded, so it can be written to `Location`. Better Auth 1.7.30 turns its origin and CSRF checks off when `NODE_ENV` is `test`; the configuration turns them on explicitly, so the tests exercise the stage behavior.

### Session and cookies

Database sessions of 7 days, refreshed once a day of use, with no cookie cache, so a revoked session fails on the next request. `rememberMe: false` on sign-up or sign-in is set back to `true` (`src/modules/auth/rules/session-policy.ts`), so every session follows these rules. Sign-out deletes the session row before it answers, once its body passes the schema (an invalid body gets `400` and keeps the session); if the delete fails, only its error type is logged, it answers `500` and keeps the cookie, so the client can repeat it. The session cookie is host-only (no `Domain`), `HttpOnly`, `SameSite=Lax` and `Path=/`, named `<AUTH_COOKIE_PREFIX>.session_token`; with `AUTH_SECURE_COOKIES=true` it is also `Secure` and gets the `__Secure-` prefix. Better Auth reads the client IP only from the internal `x-certlab-client-ip` header; it never trusts `X-Forwarded-For`. The Lambda entry point drops any incoming value of that header and sets it from the API Gateway `sourceIp`; the local server sets it from the socket address.

### Rate limits

The limiter is always on, with the per-route limits of [docs/auth-contract.md](auth-contract.md) ("Rate limits", decision D8) in `src/modules/auth/rules/rate-limits.ts`. The counters live in the `rate_limit` table, shared by every instance; the key is the client IP and the route pattern, never the concrete path. At the limit, `/auth/*` answers `429` `rate_limited` in the envelope with `Retry-After` in seconds. A request without a valid `x-certlab-client-ip` answers `500` `internal_error` before Better Auth, and a failure to read or write the counter answers `500` `internal_error`, logging only the error type. In tests, `call()` of `test/helpers/auth-harness.ts` sends a new IP on every call unless the test passes `ip`, so counters never collide between tests.

### Settings

`AUTH_ENABLED` is read once at startup. `false` (or unset) mounts nothing: `/auth/*` and its CORS do not exist, every request there, a preflight included, answers the application `404`, and no secret or database is read. `true` mounts the routes and the CORS of the contract, and every setting below is required, except `AUTH_REQUIRE_INVITE`, which is `true` when unset or empty: a missing, empty or invalid one stops the startup with one log line that names the setting, never its value.

| Setting | Local | Stage (Terraform) |
| --- | --- | --- |
| `AUTH_ENABLED` | `true` to work on auth | `var.auth_enabled`, `true` since LAB-64 |
| `AUTH_BASE_URL` | `http://localhost:3000` | `https://api.stage.certlab.app` |
| `AUTH_TRUSTED_ORIGINS` (comma-separated origins, also the CORS list) | `http://localhost:<web-port>` | `https://stage.certlab.app` |
| `AUTH_COOKIE_PREFIX` | `certlab-local` | `certlab-stage` |
| `AUTH_SECURE_COOKIES` | `false` | `true` |
| `AUTH_REQUIRE_INVITE` | unset (`true`): sign-up needs an invite | `false`: open sign-up |
| Auth secret, 32 characters or more | `AUTH_SECRET` | SSM `/certlab/stage/auth/secret`, named by `AUTH_SECRET_PARAMETER` |
| Database URL | `DATABASE_URL` | SSM `/certlab/stage/database/runtime-url`, named by `DATABASE_URL_PARAMETER` |
| Google OAuth client ID and secret | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`: a local OAuth app, or any placeholder when you do not sign in with Google | SSM `/certlab/stage/auth/google-client-id` and `/certlab/stage/auth/google-client-secret`, named by `GOOGLE_CLIENT_ID_PARAMETER` and `GOOGLE_CLIENT_SECRET_PARAMETER` ([stage OAuth apps](../commands/stage-oauth-apps.md)) |
| GitHub OAuth client ID and secret | `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`: a local OAuth app, or any placeholder when you do not sign in with GitHub | SSM `/certlab/stage/auth/github-client-id` and `/certlab/stage/auth/github-client-secret`, named by `GITHUB_CLIENT_ID_PARAMETER` and `GITHUB_CLIENT_SECRET_PARAMETER` ([stage OAuth apps](../commands/stage-oauth-apps.md)) |
| `EMAIL_FROM` (bare sender address) | Not read: the local server keeps emails in memory | `no-reply@stage.certlab.app` ([stage auth email](../commands/stage-auth-email.md)) |
| Resend API key, sending access only | Not read: the local server keeps emails in memory | SSM `/certlab/stage/auth/resend-api-key`, named by `RESEND_API_KEY_PARAMETER` ([stage auth email](../commands/stage-auth-email.md)) |
| `AUTH_SECRET_VERSION` | — | `var.auth_secret_version`, not read by the code: changing it replaces the execution environments after a secret rotation |

The Lambda reads every secret with `ssm:GetParameter` at cold start, before the first request. Its database driver is `drizzle-orm/node-postgres` with a `pg` pool, the driver the tests use; the URL must require TLS (`sslmode=require`) unless its host is loopback.

### Run locally with auth

1. Start a local PostgreSQL 18 that stays up (or use any local PostgreSQL 18), wait until it accepts connections, and apply the migrations. `db:migrate:local` accepts only a loopback host:

   ```sh
   sh -c '
   docker run -d --name certlab-pg18-dev -e POSTGRES_HOST_AUTH_METHOD=trust -p 127.0.0.1:54319:5432 postgres:18.7 >/dev/null || exit 1
   for i in $(seq 30); do
     docker exec certlab-pg18-dev pg_isready -q -h 127.0.0.1 -U postgres && exit 0
     sleep 1
   done
   echo "PostgreSQL did not accept connections within 30 s." >&2
   exit 1
   ' && DATABASE_URL=postgres://postgres@127.0.0.1:54319/postgres pnpm --filter @certlab/api db:migrate:local
   ```

   It has its own name and port, so the disposable database of [Database tests](#database-tests) (`certlab-pg18` on `54318`, removed when the tests end) can run next to it. Remove this one only after the work with the API: `docker rm -f certlab-pg18-dev`.

2. Copy `apps/api/.env.example` to `apps/api/.env.local` (Git-ignored) and set `AUTH_SECRET` to a new random value, for example the output of `openssl rand -base64 32`. `pnpm --filter @certlab/api dev` reads that file.
3. Issue an invite for your test address with the command of [Stage invites](#stage-invites), using the local `DATABASE_URL` as `CERTLAB_INVITE_DATABASE_URL`, and send its token in the `X-Certlab-Invite` header of the sign-up, or of the `POST /auth/sign-in/social` that starts a first OAuth sign-in.
4. Confirm the email of a password account. A local run keeps emails in memory and sends no confirmation link ([Email verification](auth-contract.md#email-verification)), so mark your local test account as confirmed after the sign-up, then sign in:

   ```sh
   docker exec certlab-pg18-dev psql -U postgres -c "UPDATE \"user\" SET email_verified = true WHERE email = 'tester@example.com'"
   ```

### Stage invites

With `AUTH_REQUIRE_INVITE=true` (the default; stage runs with `false`), account creation needs a single-use invite for the same email (docs/auth-contract.md, [Admission in stage](auth-contract.md#admission-in-stage)). The maintainer issues one per tester:

```sh
printf 'Invite database URL: '; stty -echo; IFS= read -r invite_url; stty echo; echo
CERTLAB_INVITE_DATABASE_URL="$invite_url" pnpm --filter @certlab/api auth:invite tester@example.com
unset invite_url
```

Paste the URL from the password manager at the prompt, where it is not echoed. It never goes on the typed command line, so the shell history does not keep it; `unset` clears it from the shell afterwards.

- The command (`src/modules/auth/commands/issue-invite.ts`) generates a random 32-byte token, stores the lower-cased email, the SHA-256 hash of the token and a 7-day expiry in `stage_invite`, and prints the token once. Hand it to the tester privately; it is never stored, logged or written to a ticket. It prints neither the URL, the email nor a text of the server.
- `CERTLAB_INVITE_DATABASE_URL` is a credential that may insert into `stage_invite`. The runtime role `certlab_app` cannot (LAB-52). In stage it is the **Neon owner**: a member of `neon_superuser`, which holds `pg_write_all_data` ([Hand-offs](neon-stage-runbook.md#hand-offs)). Use its direct URL with TLS required, taken from the password manager for one command only: never store it in `.env`, a shell profile or a ticket.
- The sign-up sends the token in `X-Certlab-Invite`. A `databaseHooks.user.create.before` hook runs inside the transaction that creates the user and consumes the invite with one conditional update through the transaction-bound adapter (`getCurrentAdapter`), so two parallel sign-ups cannot share one invite and a later failure rolls the consumption back. The Drizzle adapter runs with `transaction: true`; `test/auth.database.test.ts` proves the rollback and also runs it once with `transaction: false` to show that the check fails without it.

### Logs

The request line logs the route pattern `/auth/*`, never the path. Better Auth's own messages go to the application logger at `warn` and above as a fixed `auth library message` line with only `source` and, for an error, `errorType` (plus `causeType`, the provider error type, for a failed email send): library messages can hold an email address or a database error with values. `test/auth.database.test.ts` checks with sentinel values that no password, invite token or hash, session cookie or email reaches the logs.

## Database

The auth tables live in `src/modules/auth/persistence/schema.ts` (Drizzle ORM, PostgreSQL) and their versioned SQL in `migrations/`, which `drizzle-kit generate` writes. They follow [docs/auth-contract.md](auth-contract.md). The app connects to the database only with auth on ([Authentication](#authentication)).

| Table | Holds |
| --- | --- |
| `user`, `session`, `account`, `verification` | The Better Auth 1.7.30 core schema, as its Drizzle generator writes it for PostgreSQL |
| `rate_limit` | The Better Auth limiter counters (`rateLimit` model): `key`, `count`, `last_request` (epoch milliseconds) |
| `stage_invite` | The stage admission invites: lower-cased `email`, `token_hash` (lower-case hex SHA-256 of the token), `expires_at`, `consumed_at` (empty until used) and `created_at`. The token itself is never stored |

The TypeScript names are the Better Auth model and field names (`rateLimit.lastRequest`), which the Drizzle adapter resolves; the SQL names are their snake_case form (`rate_limit.last_request`). The schema uses standard PostgreSQL only: `gen_random_uuid()` is built in since PostgreSQL 13, and no extension is needed.

Primary keys, unique columns (`user.email`, `session.token`, `rate_limit.key`, `stage_invite.token_hash`) and foreign keys (`session.user_id` and `account.user_id` to `user.id`, `ON DELETE CASCADE`) are constraints. `stage_invite` also checks that `email` equals `lower(btrim(email))`, that `token_hash` is 64 lower-case hex characters, and that `expires_at` is after `created_at`. Every other index serves one access pattern:

| Index | Access pattern |
| --- | --- |
| `session_userId_idx` on `session(user_id)` | Listing and revoking the sessions of a user (password reset, account deletion), and the cascade from `user` |
| `account_userId_idx` on `account(user_id)` | Reading the accounts of a user (credential account on sign-in, reset and deletion, password update), and the cascade from `user` |
| `verification_identifier_idx` on `verification(identifier)` | Finding, consuming and deleting a verification value, such as a reset token, by its identifier |

Add an index only with the query it serves, in the schema comment and in this table.

### Change the schema

1. Edit `src/modules/auth/persistence/schema.ts`.
2. Run `pnpm --filter @certlab/api db:generate` and commit the new file under `migrations/` with the schema change. Never edit a migration that is already on `main`.
3. `pnpm --filter @certlab/api db:check` fails while the schema has a change that no migration holds. It runs `drizzle-kit check` and generates into a temporary copy of `migrations/`; it never connects to a database. It compares the schema with the snapshots in `migrations/meta/`, not with the SQL; `test/migration-sql.database.test.ts` checks the SQL (see [Database tests](#database-tests)). The `Test` job of CI runs both.
4. Run `pnpm --filter @certlab/api db:diagram` and commit the updated [auth-schema-diagram.md](auth-schema-diagram.md) ([Schema diagram](#schema-diagram)).

Migrations hold only statements that run inside a transaction, because the drizzle-orm migrator applies all pending ones in a single transaction and records them in `drizzle.__drizzle_migrations`. Each new migration needs a `when` newer than every migration on `main`, which `db:generate` on an up-to-date branch gives: the migration step of stage fails on a repeated or older timestamp, because the migrator would skip it. Only the `Stage Terraform` workflow migrates stage, with `db:migrate:stage` (`src/infrastructure/db/migrate-stage.ts`); see [Migrations](stage-api-deploy.md#migrations).

### Schema diagram

[auth-schema-diagram.md](auth-schema-diagram.md) is a Mermaid entity-relationship diagram of the auth tables: columns with their SQL type and nullability, primary (`PK`), unique (`UK`) and foreign (`FK`) keys, and one relationship per foreign key with its `ON DELETE` rule. GitHub renders the Mermaid block; no other tool or service is needed.

- **Generate:** `pnpm --filter @certlab/api db:diagram`. It imports `src/modules/auth/persistence/schema.ts` and writes the page with `src/infrastructure/db/schema-diagram.ts`; it needs no database, `DATABASE_URL` or credential. The same schema always gives the same text.
- **Keep it current:** `test/schema-diagram.test.ts` (part of `pnpm test`) fails while the committed page differs from a new generation.
- **Review against the migration:** the page is generated from `src/modules/auth/persistence/schema.ts`. `db:check` compares that schema only with the snapshots in `migrations/meta/`, not with the SQL. `test/migration-sql.database.test.ts` compares the catalog built from all of `migrations/` with the catalog built from the schema; it runs only when `CERTLAB_TEST_DATABASE_URL` is set (always in CI). Indexes and CHECK constraints are not drawn; they are listed above.

### Database tests

`test/auth-schema.database.test.ts` applies the migrations to a new, empty database with the `drizzle-orm/node-postgres` migrator, checks the tables, columns, constraints and indexes in the catalog, runs the migrator again and checks that nothing changes, and exercises the `stage_invite` constraints, the unique keys and the cascades. `test/migration-sql.database.test.ts` builds one empty database from the committed SQL and another one from `src/modules/auth/persistence/schema.ts` (`pushSchema` of `drizzle-kit/api`), and fails when their catalogs differ in tables (persistence, such as `UNLOGGED`, and row-level security), columns (full type with modifiers such as a timestamp precision, nullability, default, whether the column is generated, effective collation), constraint definitions (CHECK expressions included), index definitions, user triggers or rules, so a change to the SQL alone is caught too. Both run when `CERTLAB_TEST_DATABASE_URL` is set, in the form `postgres://user[:password]@<loopback host>[:port]/database` with no query string (any other host or form is refused); locally, without it, it is skipped. In CI (`CI=true`) it always runs, so a missing URL fails the job instead of skipping the tests. It creates a database with a random name on that server and drops it at the end. `test/stage-migration.database.test.ts` runs the migration step of stage (`src/infrastructure/db/stage-migration.ts`) the same way: a clean apply, a re-run, a batch whose second migration fails, a failed grant, the journal guard (an older, an equal and a repeated timestamp, and a changed applied migration) with the database left unchanged, two steps at the same time and the lock timeout. `test/db-roles.database.test.ts` checks the database roles and grants of `db/roles` (LAB-52) the same way: a database owner without superuser runs `bootstrap.sql`, a password reset and `enable-login.sql` follow, `certlab_migrator` runs the migration step with the real migrations, `grants.sql` and `verify-grants.sql`, and each role tries what it may and may not do. It also runs `readonly.sql` and `inspect-schema.sql` for the read-only metadata role `certlab_readonly` (LAB-62). Roles belong to the whole server, so it needs a superuser on a throwaway server where `certlab_app`, `certlab_migrator` and `certlab_readonly` do not exist yet, and it drops them at the end. The `Test` job of CI provides a `postgres:18.7` service, published only on the loopback interface of the runner. Locally, with Docker, this command (it works the same from bash, zsh and fish) waits up to 30 s until PostgreSQL accepts TCP connections inside the container, which the temporary server of the image's first start does not. It runs the tests only then, reports a timeout, removes the container in both cases and exits with the status of the tests (1 on a timeout):

```sh
sh -c '
docker run -d --rm --name certlab-pg18 -e POSTGRES_HOST_AUTH_METHOD=trust -p 127.0.0.1:54318:5432 postgres:18.7 >/dev/null || exit 1
ready=no
for i in $(seq 30); do
  docker exec certlab-pg18 pg_isready -q -h 127.0.0.1 -U postgres && { ready=yes; break; }
  sleep 1
done
if [ "$ready" = yes ]; then
  CERTLAB_TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54318/postgres pnpm --filter @certlab/api test
  status=$?
else
  echo "PostgreSQL did not accept connections within 30 s." >&2
  status=1
fi
docker rm -f certlab-pg18 >/dev/null
exit "$status"
'
```

## Module layout

Use this section to follow a request through the code and to decide where new code goes. The API is one Hono application with one deploy, split into modules ([design.md §4.2](design.md#42-modules)).

### Where things go

| I need to…                                                         | Go to                                                                                                    |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| Register a new route                                               | `routes.ts` of the module (`http/routes.ts` in a module with folders), mounted in `src/app.ts`           |
| Coordinate a use case: a rule, a write and a call to another module | `service.ts` of the module, or `services/` when it has several                                           |
| Add a rule that only the API applies                               | The module (`rules/` in a module with folders)                                                           |
| Add a pure rule that the web also needs                            | `packages/core`, with no Hono, Node, database or DOM dependency                                          |
| Read or write the tables of a module                               | `repository.ts` of the module, or `persistence/`, next to its Drizzle schema                             |
| Share a request or response schema with the web                    | `packages/contracts`, imported by the route                                                              |
| Add a shared technical resource (database, AWS, email, HTTP, logs) | `src/infrastructure/`                                                                                    |

### Folders

```text
src/
├── app.ts                  builds the app and mounts every module
├── lambda.ts               Lambda entry point
├── node-entry.ts           local entry point; node-server.ts serves the app
├── modules/
│   ├── auth/
│   │   ├── http/           /auth/* mount and its checks; the session check of application routes
│   │   ├── better-auth/    Better Auth configuration and the options it receives
│   │   ├── rules/          Certlab rules that Better Auth runs as hooks; the rate-limit policy
│   │   ├── services/       use cases outside a Better Auth endpoint (issue an invite)
│   │   ├── persistence/    Drizzle schema and the queries Certlab writes itself
│   │   ├── commands/       maintainer commands (auth:invite)
│   │   ├── runtime.ts      startup: settings, secrets, database, Better Auth
│   │   └── settings.ts     non-secret settings
│   ├── me/routes.ts        GET /v1/me
│   └── health/routes.ts    GET /health
└── infrastructure/
    ├── db/  aws/  email/  http/  observability/
```

### When a module grows

Start a module with one `routes.ts`: the route definition with its `@certlab/contracts` schemas and a short handler. `me` and `health` stay this way. Add a layer only when the module needs it:

1. **Extract a service** when the handler coordinates more than one step (a rule, a write, a call to another module) or when two routes run the same use case. The handler then reads the input, calls the service and turns its result into the response.
2. **Isolate queries in a repository** as soon as the module writes its own SQL or Drizzle queries. Only the module that owns a table reads or writes it; another module calls its service.
3. **Split into folders** (`http/`, `rules/`, `services/`, `persistence/`) when one folder holds too many files to tell the responsibilities apart, as in `auth`.

Other modules import only the functions and types a module exports for them, from the file that defines them, such as `requireSession` and `AuthMount` of `auth` in `me`. No `index.ts` barrels. Answers are always scored on the server.

### Example: email sign-up in `auth`

`POST /auth/sign-up/email` from the HTTP entry to Better Auth (paths under `src/modules/auth/`):

1. **Mount.** `src/app.ts` mounts `createAuthRoutes` when `AUTH_ENABLED` is `true`.
2. **HTTP entry.** `http/routes.ts` accepts only the paths of `authRouteMatrix`, applies CORS, refuses a request without a trusted client IP or with an untrusted `Origin`, and calls the Better Auth handler. It turns a Better Auth `429` into `rate_limited` and removes the session token from the body.
3. **Better Auth.** `better-auth/auth.ts` (`createAuth`) holds the options the endpoint runs with. Better Auth counts the request in the rate limit (`better-auth/rate-limit.ts`, with the policy of `rules/rate-limits.ts`) and runs the endpoint.
4. **Certlab rules.** Before the endpoint, `rules/session-policy.ts` checks the destinations, keeps `rememberMe` on and sets the default `callbackURL`. In the transaction that creates the user, `rules/admission.ts` (`admitUser`) consumes the invite. After it, `rules/email-verification.ts` sends the confirmation link through `src/infrastructure/email/`.
5. **Persistence.** Better Auth writes `user` and `account` through its Drizzle adapter on `persistence/schema.ts`; the rate-limit counters go through `persistence/rate-limit-storage.ts`.

Better Auth coordinates its own endpoints. A use case outside them goes to `services/`: `services/invites.ts` (`issueInvite`) validates the email and creates the token for `commands/issue-invite.ts`, and `persistence/invite-repository.ts` writes the row.

### Example: `GET /v1/me`

The real route, from the mount to the session check and the `userId` it returns:

1. **Mount.** `src/app.ts` adds `authCors` on `/v1/*` and mounts `createMeRoutes(options.auth)` only when auth is on, so without it `/v1/me` answers the `404`.
2. **Route.** `src/modules/me/routes.ts` defines `GET /v1/me` with `meResponseSchema` of `@certlab/contracts/me`, the `sessionCookie` security scheme of the OpenAPI document and two middlewares: `onlyGet`, then `requireSession(mount.readSession)`.
3. **Session check.** `src/modules/auth/http/require-session.ts` (`requireSession`) reads the session, copies its `Set-Cookie` headers and answers `401 unauthorized` without one, so the handler never runs. With one, it sets `userId`.
4. **Session read.** `mount.readSession` is `sessionReader` of `src/modules/auth/better-auth/session-reader.ts`, which calls `auth.api.getSession`. `createAuthMount` in `src/modules/auth/runtime.ts` puts it in the mount.
5. **Response.** The handler in `src/modules/me/routes.ts` returns `{ "userId": "…" }` with `200`.

`me` has no service and no repository: it reads no table of its own.

### Example: answering a question in `practice` (future)

Phase 2 builds this module; these files do not exist yet and the names are illustrative. Its route and contract are defined by the phase 2 issue.

1. **Handler.** `src/modules/practice/routes.ts` receives the answer of a lab session, validates it with a schema of `packages/contracts` and calls the service with the `userId` of `requireSession`. It never receives or sends the correct answer before the submission.
2. **Service.** `src/modules/practice/service.ts` loads the question, scores the answer on the server, records the `answer_attempt` event through `src/modules/practice/repository.ts` ([ADR-0009](adr/0009-content-as-code-and-answer-events.md)), and asks for XP through the service of `progress`, such as `awardAnswerXp` in `src/modules/progress/service.ts`.
3. **Boundaries.** `practice` owns `lab_session` and `answer_attempt`; `progress` owns `xp_event` and is the only module that writes it. A scoring rule that the web also needs, with no platform dependency, goes to `packages/core`.

## Test and build

```sh
pnpm --filter @certlab/api test
pnpm --filter @certlab/api typecheck
pnpm --filter @certlab/api build
```

The tests call the app with `app.request()`, start the Node server on a free localhost port, and invoke the Lambda handler with an HTTP API payload 2.0 event (`test/fixtures/http-api-v2-event.ts`). Bundling the Lambda artifact is part of the stage deploy work, see [docs/stage-api-deploy.md](stage-api-deploy.md).
