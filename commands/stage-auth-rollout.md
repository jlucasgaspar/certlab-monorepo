# Roll out auth in stage

The deploy order, the exposure gate, the maintainer steps and the rollback of authentication in stage. The rules they apply are in [`docs/auth-contract.md`](../docs/auth-contract.md).

**Who runs it:** the maintainer, with Dev for the pull requests. **Result:** auth exposed only after every gate holds, and a known way back at each step.

## Order of a deploy

Every merge to `main` runs `Stage Terraform` one at a time (concurrency group `stage-terraform`), as [Triggers](../docs/stage-api-deploy.md#triggers) describes. A run goes in this order:

1. **Build** the Lambda package of the commit.
2. **Plan and guard.** The plan, the plan guard, and the reviewed plan digest for a dispatch with apply.
3. **Tip check before the migration.** The revision must still be the tip of `main`.
4. **Migrate**, only when step 3 passed on a run that applies: a push run of the tip of `main`, or a dispatch with apply and the reviewed digest.
   - The [migration step](../docs/stage-api-deploy.md#migrations) applies every pending migration and its journal row in one transaction (drizzle-orm 0.45.4), so a failure rolls back the batch. Migrations use only statements PostgreSQL allows in a transaction (no `CREATE INDEX CONCURRENTLY`).
   - It fails before migrating when an unapplied migration has a timestamp older than or equal to the newest applied one, which the migrator would skip silently, or when two migrations share a timestamp.
   - Then it runs `apps/api/db/roles/grants.sql` and `verify-grants.sql` with the same credential ([Database roles](../docs/neon-stage-runbook.md#database-roles)).
   - A failed migration, grant or check stops the run: no apply and no smoke. Re-runs are no-ops.
5. **Tip check again, right before the apply.** The concurrency group keeps other runs out but does not stop a merge, so `main` can advance during the migration. A superseded push run skips the apply and the smoke; a dispatch fails.
6. **Apply** the reviewed plan.
7. **Smoke.** `GET /health`. The auth smoke is manual, after the push run ([Verify the rollout](#verify-the-rollout)).

- The migration is the first write of a run and comes after every read-only check. A dispatch without apply and a push run superseded at step 3 never migrate and never read the migrator credential; pull requests never run the workflow. Only the migrate step reads the migrator credential.
- Migrations are additive (expand first, contract in a later release): the running Lambda keeps the previous code until the apply ends, so that code must work on the new schema.

| State after a run | What happens next |
|---|---|
| Migration failed with a SQLSTATE that [Schema revision](../docs/stage-api-deploy.md#schema-revision) classifies as unchanged: the batch rolled back | Fix the migration in a new pull request |
| A step failed before any SQL ran (parameter, connection, role check, lock, journal read or guard) | Follow the row of that failure in [Migration failure and resume](../docs/stage-api-deploy.md#migration-failure-and-resume) |
| Result inconclusive (such as `08007`, `40003` or a cancelled step): the batch may have committed | Reconcile the schema first, from the `Schema revision` line of an authorized run, then decide whether SQL needs a fix |
| Migration applied, grants or check failed: the runtime may lack a privilege; live code unchanged | Fix the cause; the next run migrates (no-op) and reruns both files before it applies |
| Migration applied, apply skipped or failed: schema ahead of the live code, which still works because migrations are additive | The next run of the tip migrates (no-op) and applies |
| Migration and apply passed, smoke failed | After the activation pull request, turn auth off with a pull request that sets `AUTH_ENABLED` to `false`; after any other, roll back the runtime code ([Roll back](#roll-back)). The migration stays on `main` |

## Exposure point

Auth opens in two pull requests, so the routes exist before auth turns on and turning it off never deletes a route:

1. **Routes pull request, auth still off.** Adds the API Gateway routes `ANY /auth/{proxy+}`, `GET /v1/me` and `OPTIONS /v1/me` (preflight), and the matching Lambda permissions, each limited to its route by `source_arn`. `AUTH_ENABLED` stays `false`, so the Lambda reads no auth secret and answers every request there, a preflight included, with the application 404. It needs no maintainer step and can merge first. After its push run, step 1 of [Verify the rollout](#verify-the-rollout) checks the `false` state in stage by hand.
2. **Activation pull request.** Sets the default of `auth_enabled` to `true` in `infra/envs/stage/variables.tf`. In `infra/envs/stage/tests/auth-settings.tftest.hcl`, the same pull request changes the expected `AUTH_ENABLED` of `auth_is_off_by_default` to `"true"` and sets `auth_enabled = false` in the `variables` of `auth_routes_and_their_permissions_exist_with_auth_off`, so the `Terraform` check passes and the routes run still proves the off state. Nothing else changes. This is the exposure: it merges only when every gate below holds.

`ANY` reaches the Lambda for every method; the mount allowlist answers 404 outside the matrix. Both values of `AUTH_ENABLED` are tested before the activation: `apps/api/test/auth-runtime.test.ts` ("the exposed routes through the Lambda") and `infra/envs/stage/tests/auth-settings.tftest.hcl`.

## What blocks exposure

The activation pull request merges only when all of these hold, each with evidence in its ticket:

- [x] The product decisions are approved ([Product decisions](../docs/auth-contract.md#product-decisions)).
- [ ] Admission passes its tests for email sign-up and OAuth, with and without invites (`AUTH_REQUIRE_INVITE`).
- [ ] A versioned migration was applied by the pipeline, not by hand, in a run that passed both tip checks.
- [ ] `certlab_app` and `certlab_migrator` exist with their grants, each consumer reads only its parameter, and the owner credentials are replaced.
- [ ] Sign-up, sign-in, session, sign-out, cookie attributes and CORS pass their tests; the mount answers 404 outside the matrix; protected routes reject missing, invalid, expired and revoked sessions; the rate limits pass with a shared counter, path-free keys and the IP rejection.
- [ ] The SES identity is verified and a controlled send reached a test recipient before the reset flow is smoked; the reset is refused for an OAuth-only account.
- [ ] Email verification passes its tests with and without invites: a password account gets no session before it confirms, the link is single use and valid for 1 hour, and the resend is limited ([Email verification](../docs/auth-contract.md#email-verification)).
- [ ] The auth secret `/certlab/stage/auth/secret` and the four OAuth parameters exist in SSM. With auth on, a missing one stops the cold start and the Lambda serves nothing, `GET /health` included.
- [ ] The Google and GitHub stage apps exist with the stage callbacks, and the no-linking rule passes its tests; deletion passes its confirmation, re-authentication and cleanup tests.
- [ ] The automated checks pass, and an unexpected 5xx fails them. Step 1 of [Verify the rollout](#verify-the-rollout) passed after the routes pull request. There is no load suite. The CloudWatch error alarms help investigate a failure; they are not a gate.
- [ ] Stage sign-up is open (`AUTH_REQUIRE_INVITE=false`), with email confirmation (D3), an exception accepted by the maintainer ([Admission in stage](../docs/auth-contract.md#admission-in-stage)).

## Maintainer steps

Before the tickets that need them:

1. Create the Neon roles and the two database parameters, verify them, then replace the owner credentials.
2. Generate the auth secret and store it as `/certlab/stage/auth/secret`.
3. Create the SES domain identity, add its DKIM records on Cloudflare, and verify the test recipients ([stage auth email](stage-auth-email.md)).
4. Register the Google and GitHub stage OAuth apps and store their IDs and secrets in SSM ([stage OAuth apps](stage-oauth-apps.md)).
5. Apply in the console each reviewed widening of the execution role (SSM reads, SES send) and of the CI role (migration parameter), before the merge whose plan needs it.

During and after the exposure:

6. No invites while `AUTH_REQUIRE_INVITE` is `false`. With `true`, issue one per tester with the maintainer command and hand each token over privately.
7. Review and merge the routes pull request: it keeps auth off and needs no invite or other gate. Merge the activation pull request only once every gate holds. Confirm that each push run applied and passed the smoke.
8. Run the auth smoke with test accounts ([Verify the rollout](#verify-the-rollout)) and record sanitized evidence: which layer answered each check and the request IDs. Never tokens, invites, cookies, links or addresses.

## Verify the rollout

Run each step right after the push run of its pull request, from a terminal or the browser of a test account. Agents run only the read-only checks marked **read-only**; every other check is the maintainer's, with test accounts.

1. **Routes, auth off** (after the routes pull request). **Read-only.**
   - The routes and the four invoke permissions match [Check routes, function and role](stage-check.md#check-routes-function-and-role).
   - `curl -si https://api.stage.certlab.app/health` answers 200.
   - `GET /auth/get-session`, `GET /v1/me` and an `OPTIONS` preflight of each, with `Origin: https://stage.certlab.app`, answer the **application** 404: shared envelope with `not_found`, an `X-Request-ID` header and no `Access-Control-Allow-Origin`.
2. **Auth on** (after the activation pull request). The matrix below is the acceptance of the rollout: run it right after the push run. Any unexpected 5xx fails the rollout; turn auth off at once ([Roll back](#roll-back)) and diagnose with [stage diagnose](stage-diagnose.md). The rollout counts as validated only when every row passes. The [Postman collection](run-auth-collection.md) runs every row with the Stage environment.
3. **Record** in the issue, per row: date, status, the layer that answered and the `X-Request-ID`. Link the push run of each pull request.

**Which layer answered:** tell them apart with [Response classes](../docs/auth-contract.md#response-classes). An API Gateway 404 (no `X-Request-ID`) means the route is missing; an API Gateway 429 is stage throttling, not the auth limiter.

**Smoke matrix, auth on.** Origin `https://stage.certlab.app` unless the row says otherwise.

| # | Check | Expected | Layer |
|---|---|---|---|
| 1 | `GET /health` | 200 `{"status":"ok"}` | Application |
| 2 | Preflight `OPTIONS /auth/sign-in/email` and `OPTIONS /v1/me` | 204, `Access-Control-Allow-Origin` is the origin, credentials allowed | Application (CORS) |
| 3 | Same preflight from an untrusted origin | No `Access-Control-Allow-Origin` | Application (CORS) |
| 4 | `GET /auth/not-a-route` | 404 `not_found` | Application (allowlist) |
| 5 | `GET /v1/me` without a cookie, with an invalid cookie, after sign-out, and with an expired session if one exists | 401 `unauthorized` | Application (session check) |
| 6 | Sign-up by email with an address that already has an account | 200 with the generic `{ user }` body and no cookie, as for a new address; judge it by its effects: no email arrives and the existing account is unchanged | Better Auth |
| 7 | Sign-up by email, without an invite, with a verified test recipient | 200, no cookie; the confirmation email arrives | Better Auth |
| 8 | Sign-in with that account before confirming, then `GET /v1/me` without a cookie | 403 `EMAIL_NOT_VERIFIED` and no cookie; then 401 `unauthorized` | Better Auth, then Application |
| 9 | Open the confirmation link of row 7 with `curl -si`, then once more. Record the status and the `Location` without the token | First: 302 to `https://stage.certlab.app/sign-in` with no `error` and no cookie; second: 302 to the same page with `error=INVALID_TOKEN` | Better Auth (confirmation check) |
| 10 | Sign-in with that account | 200; cookie `__Secure-certlab-stage.*` with `Secure`, `HttpOnly`, `SameSite=Lax` and no `Domain`; no token in the body | Better Auth |
| 11 | `GET /auth/get-session` and `GET /v1/me` with that cookie | 200: the session, then the user id | Better Auth, then Application |
| 12 | Sign-out, then `GET /v1/me` with the old cookie | 200, then 401 | Better Auth, then Application |
| 13 | Wait 60 s after the last sign-in from this IP (row 10), then six wrong-password sign-ins in 60 s on a test account. Record all six | First five 401 `INVALID_EMAIL_OR_PASSWORD`; sixth 429 `rate_limited` with `Retry-After` | Better Auth, then Application (auth limiter) |
| 14 | Google, then GitHub, first sign-in on a new account; then a sign-in with the email of the account of row 7, twice | Account created and the stage callback returns to the trusted origin; with the existing email, both attempts redirect with `error=account_not_linked` (a link made by the first would let the second sign in) | Better Auth |
| 15 | Password reset of the email test account: the email arrives; wait 60 s after the last attempt of row 13, then the new password works and the old one fails | 200 and a received email; then 200 and 401 | Better Auth |
| 16 | Password reset request for an OAuth-only account | Generic 200, no email sent | Better Auth |
| 17 | Delete a test account without confirmation, then with confirmation and re-authentication | Refused, then 200; `GET /v1/me` with the old cookie answers 401 | Better Auth, then Application |

Keep the volume controlled: row 13 is the only burst, at most six requests. Do not test the API Gateway throttling.

## Roll back

- **Code.** Revert only the runtime code of the merge on `main` through a pull request; the push run deploys the previous code. Additive migrations stay applied, so their SQL files, snapshots and journal entries stay on `main` ([Roll back](../docs/stage-api-deploy.md#roll-back)). Reverting a provider's OAuth code leaves the accounts created with that provider with no way to sign in, since they have no password: after such a rollback, check a sign-in with that provider, and restore a runtime that has it before those accounts need to sign in again.
  - A revert that removes email verification (LAB-74) while auth is on lets a pending account sign in with its password, and that session stays valid after the code returns. Turn auth off first ([Exposure](#roll-back), below), and keep it off until the code with email verification is deployed again. Then the maintainer deletes the sessions of unconfirmed accounts with the owner credential, as in the [Neon runbook](../docs/neon-stage-runbook.md#maintainer-procedure): `DELETE FROM "session" WHERE user_id IN (SELECT id FROM "user" WHERE NOT email_verified);`. Only then turn auth on again.
- **Exposure: turn auth off, do not revert.** Reverting the routes pull request plans the deletion of the routes; the plan guard blocks it, and the routes keep reaching the deployed auth code.
  - The fast path is the Terraform environment variable `AUTH_ENABLED`. At cold start it decides whether the app mounts `/auth/*`, registers `/v1/me` and installs the CORS middleware of those paths ([CORS](../docs/auth-contract.md#cors)), so no preflight answers `204` when it is `false`.
  - A pull request that sets it to `false` is an in-place update that the guard allows; the routes stay in API Gateway. It also sets the expected `AUTH_ENABLED` of `auth_is_off_by_default` back to `"false"`. It replaces the execution environments, and the Lambda then answers every exposed route with the application 404. After the push run, check it with step 1 of [Verify the rollout](#verify-the-rollout).
  - Removing the routes themselves is a delete: follow [Delete and recreate a resource](../docs/stage-api-deploy.md#delete-and-recreate-a-resource) for the routes and their Lambda permissions.
  - A failed migration stops every push run before the apply ([Order of a deploy](#order-of-a-deploy), step 4), so `AUTH_ENABLED=false` cannot reach the Lambda. Then the maintainer stops the API by hand ([Failure, drift and rollback limits](../docs/stage-api-deploy.md#failure-drift-and-rollback-limits)) and later follows **Resume after a manual shutdown** below.
- **Credentials.** A leaked secret is rotated in SSM. A warm execution environment keeps the old auth secret, and keeps accepting cookies signed with it, until it is replaced. Rotating the auth secret takes three steps:
  1. The maintainer stores the new value in `/certlab/stage/auth/secret`.
  2. A pull request changes the non-secret `AUTH_SECRET_VERSION` environment variable in Terraform. Its push run updates the function configuration, so Lambda replaces every execution environment and the new ones read the new secret.
  3. A check confirms that a cookie signed with the old secret is rejected: `GET /auth/get-session` returns no session and `GET /v1/me` answers 401.

  Every user is signed out only after step 3 passes. If a failed migration blocks the push run, step 2 waits for the migration fix; until then, only the manual shutdown of the API stops old cookies.
- **Resume after a manual shutdown.** Fixing the migration does not bring the API back by itself: the workflow is disabled, and resources may have been deleted and removed from the state. The API comes back with auth off first:
  1. With the workflow still disabled, merge the migration fix. In the same pull request, set `AUTH_ENABLED` to `false` and, when the secret was rotated, change `AUTH_SECRET_VERSION` (the new value is already in SSM).
  2. Restore in the console the CI policy this code expects, if the shutdown restored an older one. Then enable `Stage Terraform` again.
  3. Run a dispatch with apply and the reviewed digest. It migrates, recreates the deleted resources and deploys with auth off: `/auth/*` and `/v1/me` answer the application 404, and `GET /health` answers 200.
  4. Turn auth on in a pull request that sets `AUTH_ENABLED` to `true`. Its apply reopens auth on the public domain at once; that is accepted for stage ([Admission in stage](../docs/auth-contract.md#admission-in-stage)). The push run replaces every execution environment, so every later request reads the current secret.
  5. Right after that push run, run the auth smoke. When the secret was rotated, include step 3 of the rotation. If any check fails, turn auth off again with a pull request that sets `AUTH_ENABLED` to `false`, or stop the API by hand when a deploy cannot run.
