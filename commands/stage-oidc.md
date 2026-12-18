# Change, verify or recover the CI federation

Render, apply and verify the CI role policies, recreate the GitHub OIDC federation, and stop managing it. The trust and the permission boundary they apply are in [`docs/github-oidc-runbook.md`](../docs/github-oidc-runbook.md).

**Who runs it:** the administrator in the console; the verification runs with the `certlab-stage-read` profile. **Result:** the console matches the code of the commit you apply.

## Generate the policy documents

Never copy a policy by hand. Generate it from the commit you apply:

```sh
scripts/render-stage-ci-policy.sh            # inline permission policy
scripts/render-stage-ci-policy.sh --trust    # trust policy
```

- **Needs** Terraform (`infra/.terraform-version`) and `jq`. No AWS access and no credentials.
- **Prints** the document with `<account-id>` and `<state-bucket>`. Same output on every run of the same commit.
- **Fails** if the module call gains an unknown argument, or if the output has a 12-digit number.

`scripts/compare-iam-policy.sh <expected.json> <actual.json>` compares two documents by meaning (statements by `Sid`, order ignored, everything else exact).

## Apply a policy change in the console (administrator)

1. Get the pull request that changes `infra/modules/github-oidc` reviewed.
2. On that commit: `scripts/render-stage-ci-policy.sh > policy.json`. Replace `<account-id>` and `<state-bucket>` in that local file only. Never commit or paste it.
3. In the console, as `admin` with `certlab-stage-read-write` on `certlab-stage`: **IAM → Roles → `stage-certlab-ci-deploy` → Permissions → `stage-certlab-ci-deploy` → Edit → JSON**. Replace the whole document and save. Delete the local file.
4. [Verify the policy](#verify-the-policy-in-the-console), then merge. The push run must plan no change for the federation resources.

A trust change follows the same steps with `--trust`, in **IAM → Roles → `stage-certlab-ci-deploy` → Trust relationships**.

## Verify the policy in the console

Run from the repository root, in bash, with the read-only profile. The block:

- drops exported AWS credentials and always reads `certlab-stage` with `certlab-stage-read`;
- fills the real account ID and state bucket into the rendered documents and compares them with AWS, so another account or bucket shows as a difference;
- checks that the role has only this inline policy and no attached policy;
- stops at the first error and masks errors through `scripts/compare-iam-policy.sh`.

After a difference, treat the output as private: read it locally and never paste it anywhere.

```sh
(
  set -euo pipefail
  unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_PROFILE
  export AWS_REGION=us-east-1
  tmp="$(mktemp -d)"
  trap 'rm -r "$tmp"' EXIT
  # Read-only call with the stage profile; on failure, print the error masked.
  aws_read() {
    aws --profile certlab-stage-read "$@" 2>"$tmp/error" ||
      { scripts/compare-iam-policy.sh --mask <"$tmp/error" >&2; return 1; }
  }
  account="$(aws_read sts get-caller-identity --query Account --output text)"
  bucket="$(aws_read s3api list-buckets --output text \
    --query "Buckets[?starts_with(Name, 'stage-certlab-tfstate-')].Name")"
  [[ "$account" =~ ^[0-9]{12}$ ]] || { echo 'FAIL: account ID not read'; exit 1; }
  [[ "$bucket" =~ ^stage-certlab-tfstate-[a-z0-9]{8,24}$ ]] || { echo 'FAIL: expected exactly one state bucket'; exit 1; }
  # Real values in place of the placeholders of the rendered documents.
  fill() {
    jq --arg account "$account" --arg bucket "$bucket" \
      'walk(if type == "string" then gsub("<account-id>"; $account) | gsub("<state-bucket>"; $bucket) else . end)'
  }
  scripts/render-stage-ci-policy.sh | fill > "$tmp/expected.json"
  aws_read iam get-role-policy --role-name stage-certlab-ci-deploy --policy-name stage-certlab-ci-deploy \
    --query PolicyDocument --output json > "$tmp/actual.json"
  scripts/compare-iam-policy.sh "$tmp/expected.json" "$tmp/actual.json"
  scripts/render-stage-ci-policy.sh --trust | fill > "$tmp/expected-trust.json"
  aws_read iam get-role --role-name stage-certlab-ci-deploy \
    --query Role.AssumeRolePolicyDocument --output json > "$tmp/actual-trust.json"
  scripts/compare-iam-policy.sh "$tmp/expected-trust.json" "$tmp/actual-trust.json"
  inline="$(aws_read iam list-role-policies --role-name stage-certlab-ci-deploy --query 'PolicyNames' --output json | jq -c .)"
  attached="$(aws_read iam list-attached-role-policies --role-name stage-certlab-ci-deploy \
    --query 'length(AttachedPolicies)' --output json)"
  [[ "$inline" == '["stage-certlab-ci-deploy"]' && "$attached" == 0 ]] ||
    { echo 'FAIL: expected only the inline policy stage-certlab-ci-deploy and no attached policy'; exit 1; }
  echo 'Role policies: only the inline policy, no attached policy.'
)
```

**Expected:** `IAM policies are equivalent` twice and the role policies line.

## Recreate the federation (administrator, recovery)

CI cannot create the identity it runs as. The administrator recreates only the missing piece in the console, as `admin` with `certlab-stage-read-write` on `certlab-stage` ([the exception](../docs/stage-bootstrap.md#human-access-and-root)). Every value must match the Terraform code exactly.

1. **IAM → Identity providers → Add provider.** OpenID Connect, URL `https://token.actions.githubusercontent.com`, audience `sts.amazonaws.com`, the four tags below. If a provider for that URL exists, fix its audience and tags in place instead.
2. **IAM → Roles.** If `stage-certlab-ci-deploy` exists, replace its trust policy with the [rendered](#generate-the-policy-documents) one if the provider was recreated, check its tags, and go to step 3. Otherwise **Create role → Custom trust policy** with the rendered trust policy and the real account ID. Skip permissions. Name `stage-certlab-ci-deploy`, description `GitHub Actions role for trusted workflows of the stage environment.`, path `/`, maximum session 1 hour, the four tags below.
3. **The role → Permissions.** If the inline policy `stage-certlab-ci-deploy` is missing, **Add permissions → Create inline policy → JSON** with the rendered policy, real account ID and bucket, named `stage-certlab-ci-deploy`. Attach no managed policy.
4. [Verify the policy](#verify-the-policy-in-the-console) and run the [negative check](#negative-check).
5. Run **AWS OIDC smoke test** on `main`. Expected: `OIDC smoke test passed: stage-certlab-ci-deploy/github-<run-id>-<attempt>`.
6. Dispatch **Stage Terraform** from `main` without apply. Expected: no change for the federation resources. If the state lost them, the plan shows their imports from `infra/envs/stage/imports.tf`; apply only that reviewed plan ([Reviewed plan digest](../docs/stage-api-deploy.md#reviewed-plan-digest)).

Tags on the provider and the role:

| Key | Value |
| --- | --- |
| `project` | `certlab` |
| `environment` | `stage` |
| `managed-by` | `terraform` |
| `owner` | `certlab-maintainer` |

## GitHub configuration (maintainer, once)

1. **Settings → Environments → New environment** `stage`. **Deployment branches and tags → Selected branches and tags**: only `main`. Administrators cannot bypass.
2. Add the secrets `AWS_ROLE_ARN`, `AWS_ACCOUNT_ID`, `TF_STATE_BUCKET` and the variable `AWS_REGION` = `us-east-1`. Paste values at the prompt (`gh secret set AWS_ROLE_ARN --env stage`).
3. **Settings → Actions → General → Allow specified actions**: add `aws-actions/configure-aws-credentials@*`. SHA pinning stays enforced.
4. Confirm no `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` or similar exists: `gh secret list`, `gh secret list --env stage`, `gh variable list`, `gh variable list --env stage`.

## Negative check

Read the trust policy (`aws iam get-role --role-name stage-certlab-ci-deploy --query Role.AssumeRolePolicyDocument`). Confirm:

- exactly one statement, action `sts:AssumeRoleWithWebIdentity`, the provider as the only principal;
- `StringEquals` on `aud` and `sub` with the values of [Trust](../docs/github-oidc-runbook.md#trust);
- the `stage` environment allows only `main`.

## Rollback and removal

The provider and the role carry `prevent_destroy`, but only while their configuration exists. Deleting the module call or a resource from the code drops that rule and plans a destroy. The CI role cannot run it (`AccessDenied`), but a more privileged identity could. **Never apply a plan that destroys a federation resource.** Use the `removed` block instead.

To stop managing them without deleting them:

1. Check that nothing else reads `ci_role_arn` (`git grep ci_role_arn`), then delete it from `infra/envs/stage/outputs.tf`.
2. Delete `infra/envs/stage/imports.tf`.
3. Replace the module call in `infra/envs/stage/main.tf` with:

```hcl
removed {
  from = module.github_oidc

  lifecycle {
    destroy = false
  }
}
```

The push run fails at the deletion guard (`forget` is allowed only on manual dispatch). Dispatch `Stage Terraform` without apply to review the plan, then with apply to drop them from the state and leave them in AWS ([Forget a resource](../docs/stage-api-deploy.md#forget-a-resource)). Deleting them for real is a separate maintainer decision, and every workflow loses AWS access.
