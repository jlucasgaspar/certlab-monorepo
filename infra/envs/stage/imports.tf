# The administrator creates the OIDC provider, the CI role and the Lambda execution role in the
# console, because CI cannot create IAM identities. These blocks adopt them into this state on the first
# apply, which runs in CI through that role (see docs/github-oidc-runbook.md). Once adopted,
# they are no-ops and can be removed in a later change.

import {
  to = module.github_oidc.aws_iam_openid_connect_provider.github
  id = "arn:aws:iam::${var.allowed_account_id}:oidc-provider/token.actions.githubusercontent.com"
}

import {
  to = module.github_oidc.aws_iam_role.ci
  id = "stage-certlab-ci-deploy"
}

# LAB-66. The attachments of the managed policies that replace the former inline policy. The
# administrator creates and attaches the policies before the merge
# (commands/stage-oidc.md#split-the-inline-policy-lab-66). The list must match the keys of
# ci_policy_documents in infra/modules/github-oidc/main.tf; a missing key plans a create that the
# plan guard blocks.
import {
  for_each = toset(["state", "migration", "iam", "lambda", "http-api", "api-domain", "alarms"])
  to       = module.github_oidc.aws_iam_role_policy_attachment.ci[each.key]
  id       = "stage-certlab-ci-deploy/arn:aws:iam::${var.allowed_account_id}:policy/stage-certlab-ci-deploy-${each.key}"
}

import {
  to = aws_iam_role.api_execution
  id = "stage-certlab-api"
}

import {
  to = aws_iam_role_policy.api_execution
  id = "stage-certlab-api:stage-certlab-api"
}
