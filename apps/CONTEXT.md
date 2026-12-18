# apps/

The deployable applications. Apps may depend on `packages/`; packages never depend on apps ([ADR-0002](../docs/adr/0002-monorepo.md)).

| App | What it is |
| --- | --- |
| [`api/`](api/CONTEXT.md) | Hono API, deployed to AWS Lambda in stage |
| [`web/`](web/CONTEXT.md) | Vite + React SPA, a placeholder until phase 1.6 |

`apps/mobile` arrives in a later phase ([roadmap.md](../docs/roadmap.md)).
