# apps/api/src/

Source of the API. `app.ts` builds the Hono app, `lambda.ts` is the Lambda entry point, `node-entry.ts` and `node-server.ts` run it locally, and `openapi.ts` generates the OpenAPI document.

| Folder                                       | What it holds                                              |
| -------------------------------------------- | ---------------------------------------------------------- |
| [`auth/`](auth/CONTEXT.md)                   | Better Auth integration, admission invites, session policy |
| [`aws/`](aws/CONTEXT.md)                     | Reads of SSM parameters                                    |
| [`db/`](db/CONTEXT.md)                       | Database connection and migrations                         |
| [`email/`](email/CONTEXT.md)                 | Auth email transport: SES in stage, memory locally         |
| [`health/`](health/CONTEXT.md)               | `GET /health`                                              |
| [`http/`](http/CONTEXT.md)                   | Error envelope, language, validation, request logging      |
| [`me/`](me/CONTEXT.md)                       | `GET /v1/me`, the minimal protected route                  |
| [`observability/`](observability/CONTEXT.md) | The pino logger                                            |

No `index.ts` barrels: import from the file that defines the symbol.
