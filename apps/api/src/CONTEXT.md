# apps/api/src/

Source of the API. `app.ts` builds the Hono app and mounts the modules, `lambda.ts` is the Lambda entry point, `node-entry.ts` and `node-server.ts` run it locally, and `openapi.ts` holds the OpenAPI document settings.

| Folder                                         | What it holds                                                      |
| ---------------------------------------------- | ------------------------------------------------------------------ |
| [`modules/`](modules/CONTEXT.md)               | Product modules (`auth`, `me`, `health`): routes, rules and tables |
| [`infrastructure/`](infrastructure/CONTEXT.md) | Shared technical resources: database, AWS, email, HTTP, logs       |

Where each responsibility goes, how to add a module and two worked examples are in [docs/api.md, Module layout](../../../docs/api.md#module-layout). No `index.ts` barrels: import from the file that defines the symbol.
