# apps/api/src/modules/

One folder per product module. Each module owns its routes, rules and tables, and talks to other modules through their exported functions and types, never through their tables ([design.md §4.2](../../../../docs/design.md#42-modules)).

| Folder                         | What it holds                             |
| ------------------------------ | ----------------------------------------- |
| [`me/`](me/CONTEXT.md)         | `GET /v1/me`, the minimal protected route |
| [`health/`](health/CONTEXT.md) | `GET /health`                             |
