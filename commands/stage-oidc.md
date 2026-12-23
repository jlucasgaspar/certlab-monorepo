# Change, verify or recover the CI federation

Render, apply and verify the CI role policies, split the former inline policy, recreate the GitHub OIDC federation, and stop managing it. The trust and the permission boundary they apply are in [`docs/github-oidc-runbook.md`](../docs/github-oidc-runbook.md).

**Who runs it:** the administrator in the console; the verification runs with the `certlab-stage-read` profile. **Result:** the console matches the code of the commit you apply.

## Generate the policy documents

Never copy a policy by hand. Generate it from the commit you apply:

```sh
scripts/render-stage-ci-policy.sh                   # every managed policy: {"<name>": <document>, ...}
scripts/render-stage-ci-policy.sh --policy <name>   # one managed policy, e.g. stage-certlab-ci-deploy-state
scripts/render-stage-ci-policy.sh --summary         # size of each document and number of attachments
scripts/render-stage-ci-policy.sh --trust           # trust policy
```

- **Needs** Terraform (`infra/.terraform-version`) and `jq`. No AWS access and no credentials.
- **Prints** documents with `<account-id>` and `<state-bucket>`. Same output on every run of the same commit.
- **Fails** if the module call gains an unknown argument, if the documents and the attachments of the role differ, or if the output has a 12-digit number.

`scripts/compare-iam-policy.sh <expected.json> <actual.json>` compares two documents by meaning (statements by `Sid`, order ignored, everything else exact).

## Apply a policy change in the console (administrator)

`terraform plan` does not see the content of the managed policies: Terraform adopts only their attachments, because reading a policy needs `iam:GetPolicy` and `iam:GetPolicyVersion`, which the CI role does not have. **The control is the read-only [verification](#verify-the-policy-in-the-console)**: run it after every change.

1. Get the pull request that changes `infra/modules/github-oidc` reviewed.
2. On that commit: `scripts/render-stage-ci-policy.sh --policy <name> > policy.json` for each changed policy. Replace `<account-id>` and `<state-bucket>` in that local file only. Never commit or paste it.
3. In the console, as `admin` with `certlab-stage-read-write` on `certlab-stage`: **IAM → Policies → `<name>` → Edit → JSON**. Replace the whole document and save, which makes it the default version. IAM keeps five versions: if five exist, delete the oldest non-default one first. Delete the local file.
4. [Verify the policy](#verify-the-policy-in-the-console), then merge. The push run must plan no change for the federation resources.

A new policy (a new key in `ci_policy_documents` of `infra/modules/github-oidc/main.tf`) is created in **IAM → Policies → Create policy** with that name and no description, attached in **IAM → Roles → `stage-certlab-ci-deploy` → Add permissions → Attach policies**, and gets its key in the attachment `import` block of `infra/envs/stage/imports.tf`. Without it, the push run plans a create and the [deletion guard](../docs/stage-api-deploy.md#deletion-guard) stops it.

A trust change follows the same steps with `--trust`, in **IAM → Roles → `stage-certlab-ci-deploy` → Trust relationships**.

## Verify the policy in the console

Run from the repository root, in bash, with the read-only profile `certlab-stage-read` ([setup](../docs/maintainer-local-setup.md#aws-cli-profile)). The block:

- drops exported AWS credentials and always reads `certlab-stage` with `certlab-stage-read`;
- fills the real account ID and state bucket into the rendered documents and compares each managed policy (its default version) and the trust policy with AWS, so another account or bucket shows as a difference;
- checks that the role has exactly the rendered managed policies attached, the expected inline policies, and that no other role, user or group uses those policies;
- stops at the first error and masks errors through `scripts/compare-iam-policy.sh`.

After a difference, treat the output as private: read it locally and never paste it anywhere.

```sh
(
  set -euo pipefail
  # During the LAB-66 window, before step 6 of the split: expected_inline='["stage-certlab-ci-deploy"]'
  expected_inline='[]'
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
  for name in $(jq -r 'keys[]' "$tmp/expected.json"); do
    arn="arn:aws:iam::$account:policy/$name"
    jq --arg name "$name" '.[$name]' "$tmp/expected.json" > "$tmp/expected-policy.json"
    version="$(aws_read iam get-policy --policy-arn "$arn" --query Policy.DefaultVersionId --output text)"
    aws_read iam get-policy-version --policy-arn "$arn" --version-id "$version" \
      --query PolicyVersion.Document --output json > "$tmp/actual-policy.json"
    printf '%s: ' "$name"
    scripts/compare-iam-policy.sh "$tmp/expected-policy.json" "$tmp/actual-policy.json"
    users="$(aws_read iam list-entities-for-policy --policy-arn "$arn" --output json \
      --query '{roles: PolicyRoles[].RoleName, users: PolicyUsers, groups: PolicyGroups}' | jq -c .)"
    [[ "$users" == '{"roles":["stage-certlab-ci-deploy"],"users":[],"groups":[]}' ]] ||
      { echo "FAIL: $name must be attached to stage-certlab-ci-deploy only"; exit 1; }
  done
  scripts/render-stage-ci-policy.sh --trust | fill > "$tmp/expected-trust.json"
  aws_read iam get-role --role-name stage-certlab-ci-deploy \
    --query Role.AssumeRolePolicyDocument --output json > "$tmp/actual-trust.json"
  scripts/compare-iam-policy.sh "$tmp/expected-trust.json" "$tmp/actual-trust.json"
  attached="$(aws_read iam list-attached-role-policies --role-name stage-certlab-ci-deploy \
    --query 'AttachedPolicies[].PolicyName' --output json | jq -c sort)"
  inline="$(aws_read iam list-role-policies --role-name stage-certlab-ci-deploy --query PolicyNames --output json | jq -c .)"
  [[ "$attached" == "$(jq -c 'keys | sort' "$tmp/expected.json")" && "$inline" == "$expected_inline" ]] ||
    { echo "FAIL: attached $attached, inline $inline"; exit 1; }
  echo "Role policies: $(jq length <<<"$attached") managed policies attached, inline $inline."
)
```

**Expected:** `IAM policies are equivalent` once per managed policy and once for the trust, and the role policies line.

## Split the inline policy (LAB-66)

One-time move of the CI permissions from the inline policy `stage-certlab-ci-deploy` to seven managed policies ([which ones](../docs/github-oidc-runbook.md#managed-policies)). Their union equals the inline policy exactly (`scripts/test/test-stage-ci-policy.sh`), so the role never has more or less access than before. The role keeps the inline policy until the managed policies are attached and verified.

**Window:** no other merge to `main` and no other `Stage Terraform` run from step 3 to step 7. The push run of the merge stops at the plan guard by design, so stage gets no deploy until step 5.

1. **Before the merge, create and attach.** On the reviewed head commit:
   1. **Generate.** Run `scripts/render-stage-ci-policy.sh --summary`, then for each name `scripts/render-stage-ci-policy.sh --policy <name> > <name>.json`, one file per policy, with the real account ID and bucket in those local files only.
   2. **Create.** In the console, as `admin` with `certlab-stage-read-write`: **IAM → Policies → Create policy → JSON**, paste `<name>.json`, name `<name>`, no description. Repeat for the seven.
   3. **Attach.** **IAM → Roles → `stage-certlab-ci-deploy` → Add permissions → Attach policies**: the seven policies. Keep the inline policy.
   4. **Clean up.** Delete the local files.
2. **Verify** with `expected_inline='["stage-certlab-ci-deploy"]'` in [Verify the policy](#verify-the-policy-in-the-console). Expected: seven `equivalent` lines, the trust `equivalent`, seven attached.
3. **Merge.** The push run fails at `Plan guard` with `module.github_oidc.aws_iam_role_policy.ci: forget is allowed only on manual dispatch`. Nothing is applied. Any other finding: stop.
4. **Dispatch `Stage Terraform` from `main` without apply.** Review the plan: the seven attachment imports with no change, the forget of `module.github_oidc.aws_iam_role_policy.ci`, and only the changes of the other merged commits. Nothing else in `module.github_oidc`. Copy the digest ([Reviewed plan digest](../docs/stage-api-deploy.md#reviewed-plan-digest)).
5. **Dispatch with apply** and that digest. Expected: the apply and the smoke test pass. The inline policy stays in AWS.
6. **Remove the inline policy.** Right before it, [verify](#verify-the-policy-in-the-console) again with `expected_inline='["stage-certlab-ci-deploy"]'`: the managed policies may have changed since step 2, and until now the inline policy hid any gap. Also [check the inline policy](#check-the-restored-inline-policy) with `expected_attached="$(scripts/render-stage-ci-policy.sh | jq -c 'keys | sort')"`: its content must still equal the reference, or removing it would take away an Allow that the managed policies do not hold. Stop unless the seven are `equivalent` and the inline policy is `equivalent`. Then **IAM → Roles → `stage-certlab-ci-deploy` → Permissions →** the inline policy `stage-certlab-ci-deploy` **→ Remove**, and [Verify the policy](#verify-the-policy-in-the-console) with `expected_inline='[]'`.
7. **Prove the managed policies alone.** Dispatch without apply: `Plan guard: pass (0 planned changes, ...)`. Dispatch with apply and that digest: the smoke test passes.
8. **Evidence.** On LAB-66, sanitized: the run links, the `--summary` output, the verification lines and the attached-policy count. No account ID, ARN or bucket name.

**Rollback**, without a gap in access and without more access than before. **The window stays closed** (no other merge, no other `Stage Terraform` run) until the rollback is complete.

- **Steps 1 to 5:** the inline policy is still on the role. Detach and delete the seven managed policies if they are wrong. Before the merge, that is all.
- **After step 6, immediate recovery** (on `AccessDenied` or a failed verification):
  1. Recreate the inline policy at once from `scripts/test/fixtures/stage-ci-inline-policy-before-lab-66.json`, with the real account ID and bucket, named `stage-certlab-ci-deploy` (**Add permissions → Create inline policy → JSON**). This restores every original permission, but **it is not a rollback yet**: a managed policy that differs from its rendered document still adds its extra Allows, because IAM grants the union of the attached policies.
  2. Detach the seven managed policies from the role (**Permissions → each policy → Remove**). With the inline policy back, this never takes access away, and it removes any extra access without knowing which policy differs.
  3. [Check the restored inline policy](#check-the-restored-inline-policy). Expected: the inline policy equivalent and no managed policy attached. The role now has exactly the access of before the split.
  4. Keep the window closed: with the attachments still in the Terraform state, a plan would try to recreate them, which the CI role cannot do. Then either **resume**: fix the policies to their rendered documents, attach the seven again, [verify](#verify-the-policy-in-the-console) with `expected_inline='["stage-certlab-ci-deploy"]'` (seven `equivalent`, seven attached) and go on from step 6; or do the **full rollback** below.
- **Full rollback to the inline policy**, the split in reverse order, keeping the inline policy all along:
  1. With the inline policy restored and checked, open a pull request that restores `aws_iam_role_policy.ci` and its import, and turns the attachments into a `removed` block with `destroy = false`. In the same change, drop the attachment `import` block of `infra/envs/stage/imports.tf`, and bring `scripts/render-stage-ci-policy.sh` and `scripts/test/test-stage-ci-policy.sh` back to the inline policy (no attachment override, no attachment match, the inline document compared with the fixture). Also in the same change, in `alarms`, `auth-settings`, `database-parameters` and `imports-known` (`infra/envs/stage/tests/*.tftest.hcl`), replace the `override_resource` of `module.github_oidc.aws_iam_role_policy_attachment.ci` with one of `module.github_oidc.aws_iam_role_policy.ci`, with `override_during = plan` and `id = "stage-certlab-ci-deploy:stage-certlab-ci-deploy"`; otherwise the four suites fail with `Invalid import request`. If the themed documents are merged back into one, also adapt the document list of `database-parameters`. Run `scripts/test/test-stage-ci-policy.sh` and `scripts/validate-terraform.sh` before the review, so CI passes while the window is still closed. Merge it. The plan counts what the Terraform state holds, not what the console shows: with `destroy = false`, Terraform plans one `forget` per attachment in the state without reading IAM.
     - **Attachments in the state** (every case after step 5, also when they are already detached in the console): the push run stops at `Plan guard` with `forget is allowed only on manual dispatch`, as in step 3. Go on with step 2.
     - **No attachment in the state:** the plan has no `forget`, so the push run does not stop at the guard. It applies only the import of the inline policy with no change; the guard still fails on any IAM create, update or delete in `module.github_oidc`. Check its plan as in step 2 and skip the dispatches.
  2. Dispatch `Stage Terraform` without apply. Expected plan: the import of the inline policy with no change, one `forget` for each attachment in the state (seven after step 5, even if already detached in the console), and no IAM create, update or delete. Anything else: stop. Dispatch with apply and that digest; the smoke test passes.
  3. Only now, in the console, detach any managed policy still attached and delete the seven. Terraform no longer tracks them, so the next plan does not try to recreate them.
  4. [Check the restored inline policy](#check-the-restored-inline-policy): the inline policy equivalent and `Attached managed policies: []`. Dispatch without apply: `Plan guard: pass (0 planned changes, ...)`.

### Check the restored inline policy

Read-only, with the same profile and masking as [Verify the policy](#verify-the-policy-in-the-console). It compares the inline policy of the role with the reference document and fails while the role has another inline policy or managed policies other than `expected_attached` (none after a rollback; the seven right before step 6 of the split).

```sh
(
  set -euo pipefail
  # Right before step 6 of the split: expected_attached="$(scripts/render-stage-ci-policy.sh | jq -c 'keys | sort')"
  expected_attached='[]'
  unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_PROFILE
  export AWS_REGION=us-east-1
  tmp="$(mktemp -d)"
  trap 'rm -r "$tmp"' EXIT
  aws_read() {
    aws --profile certlab-stage-read "$@" 2>"$tmp/error" ||
      { scripts/compare-iam-policy.sh --mask <"$tmp/error" >&2; return 1; }
  }
  account="$(aws_read sts get-caller-identity --query Account --output text)"
  bucket="$(aws_read s3api list-buckets --output text \
    --query "Buckets[?starts_with(Name, 'stage-certlab-tfstate-')].Name")"
  [[ "$account" =~ ^[0-9]{12}$ ]] || { echo 'FAIL: account ID not read'; exit 1; }
  [[ "$bucket" =~ ^stage-certlab-tfstate-[a-z0-9]{8,24}$ ]] || { echo 'FAIL: expected exactly one state bucket'; exit 1; }
  jq --arg account "$account" --arg bucket "$bucket" \
    'walk(if type == "string" then gsub("<account-id>"; $account) | gsub("<state-bucket>"; $bucket) else . end)' \
    scripts/test/fixtures/stage-ci-inline-policy-before-lab-66.json > "$tmp/expected-inline.json"
  aws_read iam get-role-policy --role-name stage-certlab-ci-deploy --policy-name stage-certlab-ci-deploy \
    --query PolicyDocument --output json > "$tmp/actual-inline.json"
  printf 'inline: '
  scripts/compare-iam-policy.sh "$tmp/expected-inline.json" "$tmp/actual-inline.json"
  inline="$(aws_read iam list-role-policies --role-name stage-certlab-ci-deploy --query PolicyNames --output json | jq -c sort)"
  [[ "$inline" == '["stage-certlab-ci-deploy"]' ]] || { echo "FAIL: inline policies $inline"; exit 1; }
  attached="$(aws_read iam list-attached-role-policies --role-name stage-certlab-ci-deploy \
    --query 'AttachedPolicies[].PolicyName' --output json | jq -c sort)"
  [[ "$attached" == "$expected_attached" ]] || { echo "FAIL: managed policies attached: $attached"; exit 1; }
  echo "Attached managed policies: $attached"
)
```

**Expected:** `inline: IAM policies are equivalent` and `Attached managed policies: []`.

## Recreate the federation (administrator, recovery)

CI cannot create the identity it runs as. The administrator recreates only the missing piece in the console, as `admin` with `certlab-stage-read-write` on `certlab-stage` ([the exception](../docs/stage-bootstrap.md#human-access-and-root)). Every value must match the Terraform code exactly.

1. **IAM → Identity providers → Add provider.** OpenID Connect, URL `https://token.actions.githubusercontent.com`, audience `sts.amazonaws.com`, the four tags below. If a provider for that URL exists, fix its audience and tags in place instead.
2. **IAM → Roles.** If `stage-certlab-ci-deploy` exists, replace its trust policy with the [rendered](#generate-the-policy-documents) one if the provider was recreated, check its tags, and go to step 3. Otherwise **Create role → Custom trust policy** with the rendered trust policy and the real account ID. Skip permissions. Name `stage-certlab-ci-deploy`, description `GitHub Actions role for trusted workflows of the stage environment.`, path `/`, maximum session 1 hour, the four tags below.
3. **The policies.** For each [rendered](#generate-the-policy-documents) managed policy missing in **IAM → Policies**, create it with the real account ID and bucket, the same name and no description. **The role → Permissions → Add permissions → Attach policies:** attach the seven. No inline policy.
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
