# apps/api/src/infrastructure/

Technical resources shared by every module, with no product rule ([docs/api.md, Module layout](../../../../docs/api.md#module-layout)). Today they still read three things from `modules/auth/`: the startup `SettingError` and `Environment` (`settings.ts`), the `SecretReader` type (`runtime.ts`) and the Drizzle schema that the database client and the schema diagram load.

| Folder                                       | What it holds                                               |
| -------------------------------------------- | ----------------------------------------------------------- |
| [`db/`](db/CONTEXT.md)                       | Database connection, migration commands and schema diagram  |
| [`aws/`](aws/CONTEXT.md)                     | Reads of SSM parameters                                     |
| [`email/`](email/CONTEXT.md)                 | Email transport (Resend in stage, memory locally) and messages |
| [`http/`](http/CONTEXT.md)                   | Error envelope, language, validation, request logging       |
| [`observability/`](observability/CONTEXT.md) | The pino logger                                             |
