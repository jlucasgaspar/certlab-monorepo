# Set up and check the stage auth email

Prepare Resend so the stage API can send the auth emails to any mailbox (decision D7), then prove it with controlled sends to two mailboxes.

**Who runs it:** the maintainer, on Resend, on Cloudflare for DNS, and on AWS as `admin` with `certlab-stage-read-write` on `certlab-stage`, in `us-east-1`. Agents only prepare the pull requests and read with `certlab-stage-read`. **Result:** `stage.certlab.app` is verified in Resend, a sending-only API key is in SSM, the execution role reads it, and two mailboxes received the auth emails.

The contract is [Email transport (decision D7)](../docs/auth-contract.md#email-transport-decision-d7).

| I need to… | Go to |
| --- | --- |
| Set Resend up the first time | [Steps](#steps) |
| Know which steps need approval | [Approval](#approval) |
| Understand a failed send | [Diagnose a failure](#diagnose-a-failure) |

## What the code does

- The Lambda builds the Resend transport at cold start when `AUTH_ENABLED` is `true`, with the sender of `EMAIL_FROM` (`no-reply@stage.certlab.app`) and the API key of the SSM parameter named by `RESEND_API_KEY_PARAMETER`. A missing `EMAIL_FROM`, a sender that is not a bare address, or a missing or empty key stops the cold start with a log line that names the setting only. The cold start does not check the key with Resend: a wrong or revoked key fails each send instead ([Diagnose a failure](#diagnose-a-failure)).
- It sends each message in HTML and plain text with `POST https://api.resend.com/emails`, and gives up after 5 s (`apps/api/src/infrastructure/email/resend.ts`). A failure keeps only its type (for example `validation_error`), never its text, which can name the recipient.
- Local runs and tests keep messages in memory, send nothing and need no key.
- The confirmation of a password sign-up, its resend ([Email verification](../docs/auth-contract.md#email-verification)) and the password reset ([Password reset](../docs/auth-contract.md#password-reset)) go through it. Any mailbox receives them: there is no list of recipients.

## Approval

| Step | Needs approval | Why |
| --- | --- | --- |
| 1. Add the domain in Resend | Yes | Changes an external account |
| 2. Publish the DNS records | Yes | Changes the DNS of `certlab.app` |
| 3. Create the sending API key | Yes | Creates a credential |
| 4. Store the key in SSM | Yes | Creates an AWS resource |
| 5. Widen the execution role | Yes | Changes IAM in the console |
| 6. Merge the pull request | Yes | CI deploys the Resend transport |
| 7. Controlled sends | Yes | Sends real emails |
| 8. Record the evidence | No | Text in the ticket |
| 9. Remove the SES permission | Yes | Changes IAM in the console, then a merge |

## Steps

1. **Add the domain.** Resend → **Domains** → **Add domain** → `stage.certlab.app`, region `us-east-1`, the Region of the Lambda.
2. **Publish the DNS records.** Resend shows a DKIM `TXT` record and the `MX` and SPF `TXT` records of its return-path subdomain.
   - On Cloudflare, `certlab.app` → **DNS** → add each one with the type, name, value and priority exactly as Resend shows them, **DNS only** (grey cloud).
   - Leave the SES DKIM records in place: their names differ, and removing them is not part of this setup.
   - Wait until the domain shows **Verified** (often minutes, up to 72 hours). Until then, Resend sends only to the address of the account.
3. **Create the API key.** Resend → **API Keys** → **Create API key**:
   - Name `stage-certlab-api`, permission **Sending access**, domain `stage.certlab.app`.
   - Copy it once into the password manager. Never type it in a shell, a file, a ticket, a chat or Postman.
4. **Store the key.** Systems Manager → **Parameter Store** → **Create parameter**:
   - Name `/certlab/stage/auth/resend-api-key`, tier Standard, type `SecureString`, KMS key `alias/aws/ssm`.
   - Paste the value from the password manager.
   - The four [standard tags](../docs/stage-bootstrap.md#naming-and-tags) with `managed-by = manual`.
5. **Widen the execution role**, after the pull request is reviewed and before its merge: add the `ReadEmailApiKey` statement of [Change the execution role](stage-console-change.md#change-the-execution-role) to the inline policy `stage-certlab-api`. Keep `SendAuthEmail`. Without the new statement, the push run plans an update of the console-managed policy and the [deletion guard](../docs/stage-api-deploy.md#deletion-guard) stops it.
6. **Merge the pull request.** The push run sets `RESEND_API_KEY_PARAMETER` on the function and deploys the Resend transport. It plans no change to the role policy.
7. **Controlled sends.** Use two mailboxes that you control, A and B, with no account in stage yet: for an address that already has one, the sign-up answers the same generic body and sends nothing ([Email verification](../docs/auth-contract.md#email-verification), step 1). At least one has never been verified in SES, and neither is the email of the Resend account. On each mailbox, with [the auth collection](run-auth-collection.md), finish mailbox A and wait 60 s before mailbox B: each flow signs in four times, and the sign-in limit is 5 per IP in 60 s ([Rate limits](../docs/auth-contract.md#rate-limits)).
   1. Sign up by email: the confirmation arrives from `no-reply@stage.certlab.app`.
   2. Sign in before confirming: 403 `EMAIL_NOT_VERIFIED`.
   3. Resend the confirmation: set `runResend` to `true` in the environment, run folder 2's **Resend the confirmation email**, and set it back to `false`. A new email arrives.
   4. Open the link: the account is confirmed and no session starts.
   5. Sign in: it works. Open the same link again: it is refused (`error=INVALID_TOKEN`).
   6. Request a reset: the email arrives. Set a new password: it works, and the old one is refused.

   In Resend → **Emails**, each send shows **Delivered**. In the mailbox, the headers show `DKIM` pass for `stage.certlab.app`.
8. **Record the evidence** in the issue:
   - the date and the deployed revision;
   - the result of each flow for mailbox A and mailbox B;
   - "delivered" in Resend and "DKIM pass".

   Never the address, the link, the token, the message ID or a screenshot that shows them.
9. **Remove the SES permission**, after step 8:
   1. A pull request removes `SendAuthEmail` from `infra/envs/stage/api.tf`, its test and the guides.
   2. After its review, remove the statement from the inline policy in the console, right before the merge ([order](stage-console-change.md)).
   3. Merge.

   The SES identity and its DNS records stay until you delete them by hand.

## Limits

- Free plan: 100 emails per day and 3,000 per month; the daily quota resets at 00:00 UTC.
- 10 requests per second per Resend team.
- Over a limit, Resend answers 429, and the send fails with `rate_limit_exceeded`, `daily_quota_exceeded` or `monthly_quota_exceeded`.
- Sign-ups, resends and resets share the quota, with no reserve for resets. While sign-up is open, sign-ups can use it up; resets then fail until the quota resets, and the person asks again.

## Diagnose a failure

Read the Lambda logs with `certlab-stage-read` ([stage-diagnose.md](stage-diagnose.md)). A failed send writes an `auth library message` line with `errorType` `EmailSendError` and the type in `causeType`. The answer to the client does not change: the account stays pending, and a later resend recovers it.

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Cold start fails with `setting: RESEND_API_KEY` | The parameter is missing or empty, or the role cannot read it (`errorType` such as `ParameterNotFound` or `AccessDeniedException`) | Steps 4 and 5; compare the console policy with [Change the execution role](stage-console-change.md#change-the-execution-role) |
| Cold start fails with `setting: EMAIL_FROM` | The variable is missing or not a bare address | Check `EMAIL_FROM` in `infra/envs/stage/api.tf` and the function configuration |
| `causeType` `validation_error` | The domain is not verified yet, or the key is invalid | Check that the domain shows **Verified**; then check the key (next row) |
| `causeType` `missing_api_key`, `invalid_permission` or `HTTP401`/`HTTP403` | The key is wrong, revoked, or restricted to another domain | Create a new key (step 3), update the parameter (step 4), then raise `AUTH_SECRET_VERSION` in a pull request so new execution environments read it |
| `causeType` `rate_limit_exceeded`, `daily_quota_exceeded` or `monthly_quota_exceeded` | A [limit](#limits) was reached | Wait for the reset, then resend |
| `causeType` `TimeoutError`, `TypeError`, `application_error`, `service_unavailable` or `HTTP5xx` | Resend did not answer in 5 s or was unavailable | Check the Resend status page, then resend |
| No error, and the email does not arrive | Spam folder, or the records are still pending | Check spam; check the send in Resend → **Emails**; check that the records are **DNS only** |
