# Change a console-managed stage piece

Apply a stage change that CI cannot make: the execution role, the auth secret, or removing a tag or the log retention. The OAuth credentials follow [stage OAuth apps](stage-oauth-apps.md).

**Who runs it:** the maintainer, as `admin` with `certlab-stage-read-write` on `certlab-stage`, in `us-east-1`. Agents only prepare the pull request. **Result:** the console matches the code, and the push run after the merge plans no change to the console-managed piece.

**Order for every change:** pull request reviewed → the maintainer applies it in the console → merge. Without the console step, the push run plans an update and the [deletion guard](../docs/stage-api-deploy.md#deletion-guard) stops it before the apply.

## Change the execution role

Terraform adopts the role with the two `import` blocks in `infra/envs/stage/imports.tf` (the role, and the inline policy with import ID `stage-certlab-api:stage-certlab-api`). Exact values, also in `infra/envs/stage/api.tf`. Paste the documents as they are, replacing only `<account-id>`:

- Name `stage-certlab-api`, path `/`, description `Execution role of the stage Certlab API Lambda function.`, maximum session 1 hour, no managed policy, no permissions boundary.
- The four [standard tags](../docs/stage-bootstrap.md#naming-and-tags) with `managed-by = terraform`, on the role only.
- Trust policy (no `Sid`):

  ```json
  {
    "Version": "2012-10-17",
    "Statement": [
      {
        "Effect": "Allow",
        "Principal": { "Service": "lambda.amazonaws.com" },
        "Action": "sts:AssumeRole"
      }
    ]
  }
  ```

- Inline policy `stage-certlab-api`. No `logs:CreateLogGroup`, so Lambda cannot create a group without retention. The parameters use the AWS managed key `aws/ssm`, so no KMS action is needed. The function never reads `/certlab/stage/database/migration-url`. It reads the Resend API key of the auth emails ([stage auth email](stage-auth-email.md)). Until LAB-78 closes, it keeps `SendAuthEmail`, which sends only from `no-reply@stage.certlab.app` of the SES identity `stage.certlab.app`, for a revert to SES.

  ```json
  {
    "Version": "2012-10-17",
    "Statement": [
      {
        "Sid": "WriteFunctionLogs",
        "Effect": "Allow",
        "Action": ["logs:CreateLogStream", "logs:PutLogEvents"],
        "Resource": "arn:aws:logs:us-east-1:<account-id>:log-group:/aws/lambda/stage-certlab-api:*"
      },
      {
        "Sid": "ReadRuntimeDatabaseUrl",
        "Effect": "Allow",
        "Action": "ssm:GetParameter",
        "Resource": "arn:aws:ssm:us-east-1:<account-id>:parameter/certlab/stage/database/runtime-url"
      },
      {
        "Sid": "ReadAuthSecret",
        "Effect": "Allow",
        "Action": "ssm:GetParameter",
        "Resource": "arn:aws:ssm:us-east-1:<account-id>:parameter/certlab/stage/auth/secret"
      },
      {
        "Sid": "ReadOAuthCredentials",
        "Effect": "Allow",
        "Action": "ssm:GetParameter",
        "Resource": [
          "arn:aws:ssm:us-east-1:<account-id>:parameter/certlab/stage/auth/google-client-id",
          "arn:aws:ssm:us-east-1:<account-id>:parameter/certlab/stage/auth/google-client-secret",
          "arn:aws:ssm:us-east-1:<account-id>:parameter/certlab/stage/auth/github-client-id",
          "arn:aws:ssm:us-east-1:<account-id>:parameter/certlab/stage/auth/github-client-secret"
        ]
      },
      {
        "Sid": "ReadEmailApiKey",
        "Effect": "Allow",
        "Action": "ssm:GetParameter",
        "Resource": "arn:aws:ssm:us-east-1:<account-id>:parameter/certlab/stage/auth/resend-api-key"
      },
      {
        "Sid": "SendAuthEmail",
        "Effect": "Allow",
        "Action": "ses:SendEmail",
        "Resource": [
          "arn:aws:ses:us-east-1:<account-id>:identity/stage.certlab.app",
          "arn:aws:ses:us-east-1:<account-id>:identity/*@*"
        ],
        "Condition": {
          "StringEquals": { "ses:FromAddress": "no-reply@stage.certlab.app" }
        }
      }
    ]
  }
  ```

A widening of the CI role follows the same order, with the document rendered by the code ([Apply a policy change in the console](../docs/github-oidc-runbook.md#apply-a-policy-change-in-the-console-administrator)).

## Create the auth secret

Create it once, before the pull request that sets `AUTH_ENABLED` to `true` ([Auth settings](../docs/stage-api-deploy.md#auth-settings-and-secret-phase-14)):

1. **Systems Manager → Parameter Store → Create parameter**, name `/certlab/stage/auth/secret`, tier Standard, type `SecureString`, KMS key `alias/aws/ssm`.
2. The [standard tags](../docs/stage-bootstrap.md#naming-and-tags) with `managed-by = manual`.
3. At least 32 random characters from the password manager. Never type the value in a shell, a file or a ticket.

**To rotate:** store a new value, then raise `AUTH_SECRET_VERSION` in a pull request. Record the date only.

## Remove a tag or the log retention

Removing a tag from an API Gateway resource, or the log group retention, is an in-place update that fails with `AccessDenied`: the CI role has no `apigateway:DELETE` or `logs:DeleteRetentionPolicy`, and the guard does not catch it.

1. Review the pull request that removes it from the code.
2. Remove it in the console right before the merge.
3. Merge, with no other merge in between.
