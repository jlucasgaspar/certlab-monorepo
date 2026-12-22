# Diagnose a failed stage run

Find what a failed `Stage Terraform` run changed and what to do next.

**Who runs it:** any agent or the maintainer; reading the run needs no AWS access. **Result:** the failed step, what it means, and the next action.

Open the failed run and read the first failed step. Before the migration nothing changed; from the migration on, the database may have; from the apply on, AWS may have.

## Failed step

| Failed step | Meaning | What to do |
| --- | --- | --- |
| Build the Lambda zip | Code or lock file does not build | Fix it in a pull request |
| Assume the CI role | Trust, environment or secrets do not match | See [github-oidc-runbook.md](../docs/github-oidc-runbook.md) |
| Terraform init or plan | Backend access, provider error or a denied read | Read the redacted log. A stuck lock: [docs/infrastructure.md](../docs/infrastructure.md#recovery) |
| Plan guard | A blocked change; the step lists each address and action | `delete` or replace: [Delete and recreate a resource](stage-recover-resource.md#delete-and-recreate-a-resource). `forget` on a push: [Forget a resource](stage-recover-resource.md#forget-a-resource). Console-managed IAM: fix the console or the code. `differs from the reviewed plan` or a missing key: [Reviewed plan digest](../docs/stage-api-deploy.md#reviewed-plan-digest) |
| Tip check, warning `Not migrated or applied: superseded` | A newer commit is the tip. Nothing ran | Confirm the newer run deployed; without one, dispatch from `main` |
| Tip check failed | Unreadable tip, or a dispatch that is no longer the tip | Read the log. Dispatch again from `main`, first without apply |
| Migrate the stage database, or `Migrated, not applied: superseded` | Migration, guard, grants or check failed, or schema ahead of code | [Migration failure](#migration-failure) |
| Terraform apply | AWS denied a change or the apply stopped midway | Read the redacted log and check the lock. `AccessDenied` on a tag or retention: [limits](../docs/stage-api-deploy.md#failure-drift-and-rollback-limits). A `tainted` resource: delete and recreate it |
| Check the log redaction | The API id or an `execute-api` host is in the log | **Delete all logs** of the run and open a follow-up issue |
| Smoke test | Applied, but stage does not answer the contract | `no response` or `5xx`: read the function logs ([Correlate a call](stage-check.md#correlate-a-call-in-cloudwatch-logs)). `404`: check the route and stage. Body or header: a contract regression. Roll back if the previous revision answered |

## Migration failure

Classify a run without a clear result line with [Schema revision](../docs/stage-api-deploy.md#schema-revision).

| Failure | Meaning | What to do |
| --- | --- | --- |
| Journal guard (`two migrations with the timestamp`, `out of order`, `is not applied and is not newer`) | Nothing changed. A migration has a timestamp the migrator would skip | [Fix a rejected timestamp](stage-migration-recovery.md#fix-a-rejected-timestamp). Never edit `drizzle.__drizzle_migrations` |
| `The session role is not certlab_migrator` | The parameter holds another role's URL. Nothing changed | The maintainer stores the direct URL of `certlab_migrator` ([Neon runbook](../docs/neon-stage-runbook.md#maintainer-procedure), step 3), then re-run while the commit is the tip, or dispatch from `main` |
| `migration failed with SQLSTATE`, classified unchanged | The batch rolled back | Fix the migration in a new pull request |
| Inconclusive ([Schema revision](../docs/stage-api-deploy.md#schema-revision)) | The batch may have committed | Treat the schema as unknown. Re-run while the commit is the tip, or dispatch from `main`: the next step prints the `Schema revision` line |
| `grants.sql failed`, `verify-grants.sql failed` or a false check | Migrations committed; grants rolled back or a check is false | Fix the cause in a pull request; its run migrates nothing and runs both again |
| `Another migration holds the lock` | Another session is migrating. Nothing changed | Wait, then re-run or dispatch |
| Parameter read error, or `connection`, `role check`, `lock`, `journal read` failed | Could not reach the database before migrating. Nothing changed | Check the parameter metadata (read-only) and the Neon status, then re-run or dispatch |
| `Migrated, not applied: superseded` | Schema ahead of the live code, which still works because migrations are additive | The newer commit's run migrates (no-op) and applies. Without one, dispatch from `main` |
| `Terraform apply` or `Smoke test` failed after a migration | Schema ahead, or new schema and code live | See [Failed step](#failed-step). Roll back the runtime code only ([Roll back](stage-recover-resource.md#roll-back)); migrations stay on `main` |

Stage is migrated only by an authorized run. Applying SQL by hand does not replace it.
