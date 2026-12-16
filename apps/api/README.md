# @certlab/api

Hono API of Certlab. One portable application (`src/app.ts`) is exposed through thin entry points: a Node server for local development (`src/node-server.ts`) and an AWS Lambda handler for an API Gateway HTTP API (`src/lambda.ts`). The application and its routes never import an adapter. See [ADR-0003](../../docs/adr/0003-backend-typescript-hono.md).

The endpoint needs no AWS credentials, Neon or database variables.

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

`scripts/package-lambda.mjs` bundles `src/lambda.ts` with esbuild (ESM, target `node26`, one file) into `dist/lambda-package/index.mjs` and writes `dist/lambda-package/lambda.zip`. The zip is deterministic: one stored entry, fixed timestamp and permissions, so the same commit and locked dependencies produce the same SHA-256, which the script prints. The `Stage Terraform` workflow builds it before the plan and Terraform uploads it with `filename` and `source_code_hash`. The zip is never committed. The Lambda handler is `index.handler`. See [docs/stage-api-deploy.md](../../docs/stage-api-deploy.md).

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

The API logs with [pino](https://getpino.io): one JSON object per line on stdout, with no transport and no worker thread, so it works in the single file Lambda bundle and in CloudWatch Logs. After each response it writes one `request completed` line (`src/http/request-logging.ts`):

```json
{"level":"info","time":"2026-12-03T12:00:00.000Z","requestId":"5c5896f6-7408-425f-b8f9-f03cd0333b97","apiGatewayRequestId":"abc=","lambdaRequestId":"6d9f…","method":"GET","route":"/health","status":200,"durationMs":0.685,"msg":"request completed"}
```

- `requestId` is the value of the `X-Request-ID` response header. Handlers can log through `c.get('logger')` to emit more lines bound to the same id.
- `level` is `info` below 400, `warn` for 4xx and `error` for 5xx. The default level is `info`; set `LOG_LEVEL` (for example `silent` or `debug`) to change it.
- `route` is the registered route pattern (`/items/:id`), or `unmatched` when no route matched, never the request path. Only the fields above are logged: never headers (`Authorization`, `Cookie`, `Set-Cookie`), the query string or the body.
- In the Lambda adapter (`src/lambda.ts`), `apiGatewayRequestId` and `lambdaRequestId` carry the API Gateway request id and the Lambda invocation id when the event has them. Values with unexpected characters are dropped.
- A thrown `HTTPException` with a 4xx status keeps its status and logs at `warn`. Any other thrown error becomes a `500` with the generic `internal_error` envelope; its log line adds only `errorType` (the error class name), never the message or stack.

Locally, the lines go to the terminal that runs `pnpm --filter @certlab/api dev`. In stage they go to the CloudWatch log group of the function. The tests keep them quiet with `LOG_LEVEL=silent`.

## Errors

Every error produced by the application uses one envelope, defined in `@certlab/contracts/errors`:

```json
{ "error": { "code": "not_found", "message": "The requested resource was not found." } }
```

- A path that matches no route answers `404` through the Hono not-found handler.
- A handler or middleware that throws `HTTPException` with a 4xx status gets that status back with a fixed code (`src/http/errors.ts`):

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

- An input that fails the Zod schema of an OpenAPI route answers `400` with code `validation_failed`. `details.issues` lists only the path and the Zod issue code of each failure, never the submitted value. It holds at most the first 20 issues, so fixing the reported inputs can reveal more. Each path segment is checked against the schema of the failing input at that position: a key stays only where an object declares it and an index only inside an array or a tuple. Any other segment, such as a record key the caller sent, becomes `*`, even when the same name is a field elsewhere. A schema whose issue paths cannot be predicted (a refinement, a transform, an intersection, a custom type) hides the path from its position on, even when another branch declares the segment. Each route gets a validation hook bound to its own request schemas: define routes on an `OpenAPIHono` wrapped with `withValidationHooks` (`src/http/validation.ts`), as `createApp` and `createHealthRoutes` do. A route of a sub-app without it falls back to a default hook that hides every segment. A body that is not valid JSON answers `400` `bad_request`. On a route whose body has a schema, a request whose `Content-Type` matches none of the declared media types (for example `text/plain` on a JSON route) answers `415` with code `request_failed`: fix the header, not the body.
- Any other thrown error, a 5xx `HTTPException` included, answers `500` with code `internal_error` and a generic, localized message.
- The codes are defined once in `@certlab/contracts/errors` (`errorCodes`). The API has one message per code in each language, and the typecheck fails when the two lists diverge. A flow that needs its own code adds it to the contract in the ticket of that flow.
- `code` is stable and the same in every language. Clients branch on `code`, never on `message`.
- `message` follows the `Accept-Language` request header (`en` or `pt-BR`) and `Content-Language` states the language delivered. A missing header, or one without a supported language, falls back to `en`. The wildcard `*` selects `en` unless an explicit supported language has a higher quality.

```sh
curl -i -H 'Accept-Language: pt-BR' http://localhost:3000/does-not-exist
```

The negotiation lives in `src/http/language.ts` and the response builder in `src/http/errors.ts`, so other application errors can reuse them.

## OpenAPI and Swagger UI

The OpenAPI 3.1 document is generated from the route definitions and the Zod schemas of `@certlab/contracts`. The local server serves it, with Swagger UI, in development only:

- Swagger UI: <http://localhost:3000/docs>
- OpenAPI document: <http://localhost:3000/openapi.json>

The Lambda entry point does not serve them. The 404 documented on `GET /health` describes the Hono not-found behavior for any unknown route; `/health` itself never returns it.

## Test and build

```sh
pnpm --filter @certlab/api test
pnpm --filter @certlab/api typecheck
pnpm --filter @certlab/api build
```

The tests call the app with `app.request()`, start the Node server on a free localhost port, and invoke the Lambda handler with an HTTP API payload 2.0 event (`test/fixtures/http-api-v2-event.ts`). Bundling the Lambda artifact is part of the stage deploy work, see [docs/stage-api-deploy.md](../../docs/stage-api-deploy.md).
