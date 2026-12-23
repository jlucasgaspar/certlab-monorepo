# apps/api/src/modules/auth/

The auth module: Better Auth under `/auth/*`, invite admission, the session policy and the session check of application routes. The contract is [docs/auth-contract.md](../../../../../docs/auth-contract.md); the sign-up walkthrough is in [docs/api.md, Module layout](../../../../../docs/api.md#module-layout).

| Path                                     | What it holds                                                                                    |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------ |
| [`http/`](http/CONTEXT.md)               | HTTP entry: the `/auth/*` mount and its allowlist, CORS, origin and IP checks; the session check |
| [`better-auth/`](better-auth/CONTEXT.md) | The Better Auth configuration and the adapters it receives                                       |
| [`rules/`](rules/CONTEXT.md)             | Certlab rules that Better Auth runs as hooks, and the rate-limit policy                          |
| [`services/`](services/CONTEXT.md)       | Use cases that Certlab runs outside a Better Auth endpoint                                       |
| [`persistence/`](persistence/CONTEXT.md) | The Drizzle schema of the auth tables and the queries written by Certlab                         |
| [`commands/`](commands/CONTEXT.md)       | Maintainer commands run with `tsx`                                                               |
| [`runtime.ts`](runtime.ts)                             | Startup: reads settings and secrets, builds Better Auth and what the app mounts                  |
| [`settings.ts`](settings.ts)                            | Non-secret settings from the environment                                                         |
