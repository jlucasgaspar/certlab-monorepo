# postman/

**Run the auth and health flows of the API from one Postman collection, in Local or Stage, without building requests or copying values between them.**

| File | What it holds |
| --- | --- |
| [`certlab-auth.postman_collection.json`](certlab-auth.postman_collection.json) | Every route of the [auth route matrix](../docs/auth-contract.md#route-matrix), with `GET /health` and `GET /v1/me`, and tests on status, code, cookies and CORS |
| [`certlab-local.postman_environment.json`](certlab-local.postman_environment.json) | `baseUrl` and `origin` of the [local API](../docs/api.md#run-locally-with-auth), invites on |
| [`certlab-stage.postman_environment.json`](certlab-stage.postman_environment.json) | `baseUrl` and `origin` of stage, open sign-up |

The files hold no credential, cookie or token. You fill the secret variables (`email`, `password`, the pasted links) in your own Postman, as current values, which Postman keeps local.

## Run it

1. **Import** the three files in Postman (**Import**, drop them) and pick the environment in the top-right selector. Switching it changes `baseUrl` and `origin`; no request needs an edit.
2. **Set** `email` and `password` of a test account. In Stage, use a recipient verified in SES ([stage auth email](../commands/stage-auth-email.md)). Locally, issue an invite ([Stage invites](../docs/api.md#stage-invites), with the local database URL) and put the token in `inviteToken`.
3. **Run folders 1 and 2** in the Runner.
4. **Confirm the email.**
   - Stage: copy the link of the confirmation email into `verificationLink`, then run folder 3.
   - Local: there is no email; run the SQL of [Run locally with auth](../docs/api.md#run-locally-with-auth), step 4, and skip folder 3.
5. **Run folders 4 and 7.** After the sign-out, `/v1/me` with the old cookie answers 401.
6. **Stage only, when needed:** folder 5 (reset: paste the reset link into `resetLink` and set `newPassword`) and folder 6 (Google and GitHub, below).
7. **On their own:** folder 8 (rate limit; wait 60 s after the last sign-in) and folder 9 (deletes the account of the environment: use a disposable one).

The Runner console prints one line per request with its status and `X-Request-ID`, the record that [Verify the rollout](../commands/stage-auth-rollout.md#verify-the-rollout) asks for. The sign-up limit is 5 per 10 minutes per IP: wait before running folder 2 again.

## Google and GitHub (folder 6)

The callback needs the OAuth state cookie that the start request leaves in Postman, so the browser signs in at the provider and Postman finishes the flow:

1. In Chrome, open DevTools → ⋮ → **More tools** → **Network request blocking**, and block `api.stage.certlab.app/auth/callback/*`.
2. Run the provider's **start** request. Open `oauthUrl` of the environment in that Chrome tab and sign in.
3. In the **Network** tab, right-click the blocked callback → **Copy** → **Copy URL**, and paste it into `oauthCallbackUrl`.
4. Run the provider's **callback** request, then its `/v1/me`.
5. For **Callback, email of an existing account**, start again with a provider account whose email is the password account of folder 2, and run it twice: both answer `account_not_linked`.

## Folders and the smoke matrix

| Folder | Rows of the [stage smoke matrix](../commands/stage-auth-rollout.md#verify-the-rollout) | Local |
| --- | --- | --- |
| 1. Health, CORS and routes | 1 to 5 | ✓ |
| 2. Sign up, before the confirmation | 6 to 8 | ✓ |
| 3. Confirm the email | 9 | — |
| 4. Session and sign-out | 10 to 12, and 5 after sign-out | ✓ |
| 5. Password reset | 15 | — |
| 6. Google and GitHub | 14 and 16 | — |
| 7. Error examples | Wrong password, untrusted origin, no session, invalid invite (invites on only) | ✓ |
| 8. Rate limit | 13 | ✓ |
| 9. Delete the account | 17 | ✓ |
