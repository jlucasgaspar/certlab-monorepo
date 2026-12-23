# Set up and check the stage auth email

Prepare SES so the stage API can send auth emails (decision D7), then prove it with one controlled send.

**Who runs it:** the maintainer, as `admin` with `certlab-stage-read-write` on `certlab-stage`, in `us-east-1`, and on Cloudflare for DNS. Agents only prepare the pull request and read with `certlab-stage-read`. **Result:** the identity `stage.certlab.app` is verified, a test recipient is verified, the execution role may send from `no-reply@stage.certlab.app`, and one controlled send reached the test recipient.

The contract is [Email transport (decision D7)](../docs/auth-contract.md#email-transport-decision-d7).

| I need to… | Go to |
| --- | --- |
| Set SES up the first time | [Steps](#steps) |
| Know which steps need approval | [Approval](#approval) |
| Understand a failed send | [Diagnose a failure](#diagnose-a-failure) |

## What the code does

- The Lambda builds the SES transport at cold start when `AUTH_ENABLED` is `true`, with the sender of `EMAIL_FROM` (set by Terraform to `no-reply@stage.certlab.app`). A missing or invalid `EMAIL_FROM` stops the cold start with a log line that names the setting only.
- It sends each message in HTML and plain text through the SES v2 API in `us-east-1` (`apps/api/src/infrastructure/email/ses.ts`). A failure keeps only the SES error type (for example `MessageRejected`), never its text, which can name the recipient.
- Local runs and tests keep messages in memory and send nothing.
- The password reset (LAB-58) sends through this transport, only to an account with a password ([Password reset](../docs/auth-contract.md#password-reset)).
- The confirmation link of a password sign-up (LAB-74) also goes through it ([Email verification](../docs/auth-contract.md#email-verification)). In the sandbox, a sign-up by password can be confirmed only from a verified test recipient.

## Approval

| Step | Needs approval | Why |
| --- | --- | --- |
| 1. Create the SES identity | Yes | Creates an AWS resource |
| 2. Publish the DKIM records | Yes | Changes the DNS of `certlab.app` |
| 3. Verify the test recipient | Yes | Creates an AWS resource and emails the recipient |
| 4. Widen the execution role | Yes | Changes IAM in the console |
| 5. Merge the pull request | Yes | CI applies `EMAIL_FROM` and the role policy code |
| 6. Controlled send | Yes | Sends a real email |
| 7. Record the evidence | No | Text in the ticket |

## Steps

1. **Create the identity.** SES → **Identities** → **Create identity** → **Domain** `stage.certlab.app`.
   - **Easy DKIM**, RSA 2048-bit, **DKIM signatures** on.
   - Leave **Use a custom MAIL FROM domain** off (see [SPF and DKIM](#spf-and-dkim)).
   - Leave the account in the sandbox. Do not request production access.
   - The four [standard tags](../docs/stage-bootstrap.md#naming-and-tags) with `managed-by = manual`.
2. **Publish the DKIM records.** SES shows three CNAME records. On Cloudflare, `certlab.app` → **DNS** → add each one as **CNAME**, **DNS only** (grey cloud), with the name and target exactly as SES shows them. Wait until the identity shows **Verified** (minutes to a few hours).
3. **Verify the test recipient.** SES → **Identities** → **Create identity** → **Email address**, a mailbox you control, with the same four tags. Open the SES email and confirm it. Never write the address in the repository, a ticket, a pull request or a chat.
4. **Widen the execution role**, after the pull request is reviewed and before its merge: add the `SendAuthEmail` statement of [Change the execution role](stage-console-change.md#change-the-execution-role) to the inline policy `stage-certlab-api`. Without it, the push run plans an update of the console-managed policy and the [deletion guard](../docs/stage-api-deploy.md#deletion-guard) stops it.
5. **Merge the pull request.** The push run sets `EMAIL_FROM` on the function and plans no change to the role policy.
6. **Controlled send.** SES → **Identities** → `stage.certlab.app` → **Send test email**:
   - **Email format** Formatted, **From** `no-reply`, **Scenario** Custom, **Custom recipient** the verified test address.
   - Subject `Certlab stage test`, body `Controlled send of the stage email transport.` No token, link or private data.
   - Confirm that the message arrived, and check the headers: `DKIM` pass for `stage.certlab.app`.
7. **Record the evidence** in the issue: the date, "received" and "DKIM pass". Never the address, the message ID or a screenshot that shows the address.

The console send proves the identity, the DNS and the recipient. The Lambda path (role permission and transport code) runs for the first time in the password reset smoke of LAB-58.

## SPF and DKIM

- Without a custom MAIL FROM domain, SES uses its own `amazonses.com` envelope sender. SPF passes for that domain, and DMARC aligns through DKIM on `stage.certlab.app`. No MX or SPF record is needed on Cloudflare.
- A custom MAIL FROM domain (for example `mail.stage.certlab.app`) adds an MX and a TXT `v=spf1 include:amazonses.com ~all` record on Cloudflare. It is not needed while stage sends only to verified test recipients.

## Sandbox limits

- SES delivers only to verified identities: a message to any other address fails with `MessageRejected`.
- At most 200 messages per 24 hours and 1 per second.
- Opening stage beyond invited testers needs the D3 review and is not part of this setup ([Admission in stage](../docs/auth-contract.md#admission-in-stage)).

## Diagnose a failure

The controlled send of step 6 runs in the SES console, not in the Lambda: read its error in the console, where **Send test email** shows it. The Lambda logs have nothing about that send. Only the cold start failure of the first row is in the Lambda logs, read with `certlab-stage-read` ([stage-diagnose.md](stage-diagnose.md)).

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Cold start fails with `setting: EMAIL_FROM` | The variable is missing or not a bare address | Check `EMAIL_FROM` in `infra/envs/stage/api.tf` and the function configuration |
| `MessageRejected` | The recipient is not verified, or the identity is not verified yet | Steps 2 and 3; check that the identity shows **Verified** |
| `AccessDeniedException` | The `SendAuthEmail` statement is missing, lacks one of its two resources (the domain identity, and `identity/*@*` for the verified recipient that the sandbox also authorizes) or has another sender | Compare the console policy with [Change the execution role](stage-console-change.md#change-the-execution-role), resource by resource; never widen beyond it in the console |
| `MailFromDomainNotVerifiedException` | A custom MAIL FROM domain was turned on without its records | Turn it off or publish its MX and SPF records |
| `SendingPausedException` or `AccountSuspendedException` | SES paused sending for the account | SES → **Account dashboard**; follow the reason shown there |
| The test email does not arrive, no error | Spam folder, or DKIM still pending | Check spam; wait for **Verified**; check the CNAMEs are **DNS only** |
