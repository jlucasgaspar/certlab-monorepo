# Run the auth collection

Run the auth and health flows of the API in Postman, in Local or Stage, with the [collection of `postman/`](../postman/CONTEXT.md).

**Who runs it:** anyone locally. In Stage, the maintainer, with test accounts. **Result:** every test of the folders run passes, and the Runner console holds one line per request with its status and `X-Request-ID`, the record that [Verify the rollout](stage-auth-rollout.md#verify-the-rollout) asks for.

The files hold no credential, cookie or token. Fill the secret variables (`email`, `password`, the pasted links) in your own Postman, as current values, which Postman keeps local.

## Run it

1. **Import** the three files of `postman/` in Postman (**Import**, drop them) and pick the environment in the top-right selector. Switching it changes `baseUrl` and `origin`; no request needs an edit.
2. **Set** `email` and `password` of a test account. In Stage, use a mailbox you control: Resend delivers to any address ([stage auth email](stage-auth-email.md)). Locally, issue an invite ([Stage invites](../docs/api.md#stage-invites), with the local database URL) and put the token in `inviteToken`.
3. **Run folders 1 and 2** in the Runner.
4. **Confirm the email.**
   - Stage: copy the link of the confirmation email into `verificationLink`, then run folder 3. If the email does not arrive, set `runResend` to `true`, run folder 2's **Resend the confirmation email**, and set it back to `false`.
   - Local: there is no email; run the SQL of [Run locally with auth](../docs/api.md#run-locally-with-auth), step 4, and skip folder 3.
5. **Run folders 4 and 7.** After the sign-out, `/v1/me` with the old cookie answers 401.
6. **Stage only, when needed:** folder 5 (reset: paste the reset link into `resetLink` and set `newPassword`) and folder 6 ([Google and GitHub](#google-and-github)).
7. **On their own, one at a time:** folder 8 (rate limit; wait 60 s after the last sign-in) and folder 9 (deletes the account of the environment: use a disposable one). Each one runs only with its flag set to `true` in the environment, `runRateLimit` or `runAccountDeletion`, and skips every request otherwise, so a Runner pass over the whole collection never trips the limit or deletes the account. Select only that folder in the Runner, and set the flag back to `false` after it.

A request that needs a pasted value (`verificationLink`, `resetLink`, `oauthCallbackUrl`) skips itself while it is empty, and the invalid-invite example skips itself unless `requireInvite` is `true`.

Folders 2 and 7 use 3 of the sign-ups and folder 9 the whole account-deletion budget of the [rate limits](../docs/auth-contract.md#rate-limits): running them again before the window ends answers 429.

## Google and GitHub

The callback needs the OAuth state cookie that the start request leaves in Postman, so the browser signs in at the provider and Postman finishes the flow:

1. In Chrome, open DevTools → ⋮ → **More tools** → **Network request blocking**, and block `api.stage.certlab.app/auth/callback/*`.
2. Run the provider's **start** request. Open `oauthUrl` of the environment in that Chrome tab and sign in.
3. In the **Network** tab, right-click the blocked callback → **Copy** → **Copy URL**, and paste it into `oauthCallbackUrl`.
4. Run the provider's **callback** request, then its `/v1/me`.
5. For **Callback, email of an existing account**, use a provider account whose email is the password account of folder 2 and do the whole flow twice: the provider's **start**, the sign-in in Chrome, a new blocked callback URL in `oauthCallbackUrl`, then this request. A used callback URL cannot be sent again. Both attempts answer `account_not_linked`.
