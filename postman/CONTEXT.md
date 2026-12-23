# postman/

**Run the auth and health flows of the API from one Postman collection, in Local or Stage, without building requests or copying values between them.** How to run it: [run the auth collection](../commands/run-auth-collection.md).

| File | What it holds |
| --- | --- |
| [`certlab-auth.postman_collection.json`](certlab-auth.postman_collection.json) | Every route of the [auth route matrix](../docs/auth-contract.md#route-matrix), with `GET /health` and `GET /v1/me`, and tests on status, code, cookies and CORS |
| [`certlab-local.postman_environment.json`](certlab-local.postman_environment.json) | `baseUrl` and `origin` of the [local API](../docs/api.md#run-locally-with-auth), invites on |
| [`certlab-stage.postman_environment.json`](certlab-stage.postman_environment.json) | `baseUrl` and `origin` of stage, open sign-up |

## Folders and the smoke matrix

| Folder | Rows of the [stage smoke matrix](../commands/stage-auth-rollout.md#verify-the-rollout) | Local |
| --- | --- | --- |
| 1. Health, CORS and routes | 1 to 5 | ✓ |
| 2. Sign up, before the confirmation | 6 to 8, and the resend of the confirmation (`runResend`) | ✓ |
| 3. Confirm the email | 9 | — |
| 4. Session and sign-out | 10 to 12, and 5 after sign-out | ✓ |
| 5. Password reset | 15 | — |
| 6. Google and GitHub | 14 and 16 | — |
| 7. Error examples | Wrong password, untrusted origin, invalid invite (invites on only) | ✓ |
| 8. Rate limit (`runRateLimit`) | 13 | ✓ |
| 9. Delete the account (`runAccountDeletion`) | 17 | ✓ |
