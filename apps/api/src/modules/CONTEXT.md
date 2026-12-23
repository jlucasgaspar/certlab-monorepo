# apps/api/src/modules/

One folder per product module. Each module owns its routes, rules and tables, and talks to other modules through their exported functions and types, never through their tables ([docs/api.md, Module layout](../../../../docs/api.md#module-layout)).

| Folder                         | What it holds                                                        |
| ------------------------------ | -------------------------------------------------------------------- |
| [`auth/`](auth/CONTEXT.md)     | Better Auth integration, admission invites, session policy and check |
| [`me/`](me/CONTEXT.md)         | `GET /v1/me`, the minimal protected route                            |
| [`health/`](health/CONTEXT.md) | `GET /health`                                                        |
