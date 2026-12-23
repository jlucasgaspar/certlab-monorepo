# apps/api/src/modules/auth/http/

HTTP entry of the module. [`routes.ts`](routes.ts) mounts `/auth/*` as an allowlist, applies CORS and the origin and client IP checks, hands the request to the Better Auth handler and removes the session token from the body. [`require-session.ts`](require-session.ts) is the session check that application routes such as `GET /v1/me` put before their handler.
