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

import {
  to = module.github_oidc.aws_iam_role_policy.ci
  id = "stage-certlab-ci-deploy:stage-certlab-ci-deploy"
}

import {
  to = aws_iam_role.api_execution
  id = "stage-certlab-api"
}

import {
  to = aws_iam_role_policy.api_execution
  id = "stage-certlab-api:stage-certlab-api"
}
