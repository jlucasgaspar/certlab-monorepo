# apps/api/src/

Source of the API. `app.ts` builds the Hono app and mounts the modules, `lambda.ts` is the Lambda entry point, `node-entry.ts` and `node-server.ts` run it locally, and `openapi.ts` holds the OpenAPI document settings.

| Folder                                         | What it holds                                                |
| ---------------------------------------------- | ------------------------------------------------------------ |
| [`auth/`](auth/CONTEXT.md)                     | Better Auth integration, admission invites, session policy   |
| [`modules/`](modules/CONTEXT.md)               | Product modules: `me` and `health`                           |
| [`infrastructure/`](infrastructure/CONTEXT.md) | Shared technical resources: database, AWS, email, HTTP, logs |

No `index.ts` barrels: import from the file that defines the symbol.
