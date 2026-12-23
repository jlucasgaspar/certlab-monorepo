# apps/api/src/infrastructure/db/

The runtime database connection, the migration commands, local and stage, and the auth schema diagram generator (`db:diagram`: [`write-schema-diagram.ts`](write-schema-diagram.ts) writes the page that [`schema-diagram.ts`](schema-diagram.ts) renders). The stage migration step and its guards are in [docs/stage-api-deploy.md](../../../../../docs/stage-api-deploy.md#migrations).
