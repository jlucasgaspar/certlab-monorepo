# Recover a stage resource

Undo a bad deploy, get a change past the deletion guard, or stop managing a resource, without a delete from CI.

**Who runs it:** the maintainer, for every console step, dispatch and merge. Agents never change AWS; they only read and prepare pull requests. **Result:** the reviewed plan applied, the smoke test passing, and the next plan with no change.

**Stop at any check that fails** and do not continue to the next step.

| I need to… | Go to |
| --- | --- |
| Undo a bad runtime change | [Roll back](#roll-back) |
| Replace a resource, recover a `tainted` one, or revert such a change | [Delete and recreate a resource](#delete-and-recreate-a-resource) |
| Drop a resource from the state and keep it in AWS | [Forget a resource](#forget-a-resource) |
| Forget one of the four alarms | [Forget one alarm](#forget-one-alarm) |
| Stop managing all the alarms | [Stop managing all four alarms](#stop-managing-all-four-alarms) |

## Hold the runs

Hold merges and dispatches until the procedure ends. Wait until no `Stage Terraform` run is pending, queued, waiting or in progress. This reads every page and prints each run that is not completed; continue only when it succeeds and prints nothing:

```sh
gh api --method GET --paginate \
  'repos/jlucasgaspar/certlab-monorepo/actions/workflows/stage-terraform.yml/runs?per_page=100' \
  --jq '.workflow_runs[] | select(.status != "completed") | "\(.id) \(.status)"'
```

## Roll back

1. Open a pull request on the current `main` that undoes only the runtime change of the bad merge: the Lambda code (`apps/api/src` and the `packages` it bundles) and its tests. Undo the change, not the whole file. **Keep on `main`:** `apps/api/migrations` and what its checks use (`apps/api/src/modules/auth/persistence/schema.ts`, `apps/api/db/roles`, the migration step in `apps/api/src/infrastructure/db`, the migration tests), and `.github/workflows`, `scripts` and `infra`. If undoing needs a change in one of those, fix forward instead.
2. Read the whole diff before opening it. `pnpm --filter @certlab/api db:check` and `pnpm test` with the database tests must pass.
3. After the merge, the push run applies an in-place update of the function. The smoke test must pass, and the job summary shows the live revision.

This works only for in-place changes. A rollback that would replace a resource follows [Delete and recreate a resource](#delete-and-recreate-a-resource).

## Delete and recreate a resource

For a change that forces a replacement, a `tainted` resource or the revert of such a change.

1. The merge's run fails at `Plan guard`; nothing is applied. Read the blocked addresses.
2. [Hold the runs](#hold-the-runs) until step 5 ends.
3. With `certlab-stage-read-write`, delete in the console each blocked resource and each dependent that the plan replaces with it (for example the `aws_lambda_permission` whose `source_arn` contains the API `execution_arn`). The federation and the execution role follow their own procedures, never this one. Stage may stop answering until step 5.
4. Dispatch with `apply` unchecked. The plan creates the deleted resources, shows `0 to destroy`, and the guard passes. Copy the digest.
5. Dispatch with `apply` checked and that digest. The smoke test must pass (after a recreated custom domain, update the piece 4 CNAME first).

## Forget a resource

`forget` drops a resource from the state and leaves it in AWS (a `removed` block with `destroy = false`). Only on manual dispatch, with the plan reviewed:

1. A reviewed pull request adds the `removed` block ([rollback and removal](../docs/github-oidc-runbook.md#rollback-and-removal)). A `removed` block cannot name a `for_each` instance key: for one instance, see [Forget one alarm](#forget-one-alarm).
2. The push run fails at `Plan guard` with `forget is allowed only on manual dispatch`, as expected. [Hold the runs](#hold-the-runs) until step 4 ends.
3. Dispatch without apply. Review: only the expected `forget`, `0 to destroy`. Copy the digest.
4. Dispatch with apply and that digest.

## Forget one alarm

The four alarms are instances of one `for_each` resource, and a `removed` block cannot name an instance key (Terraform fails with `Resource instance keys not allowed`). So one reviewed pull request moves that instance to a resource of its own and forgets that resource. Example for `lambda-duration`:

1. Delete the `lambda-duration` key from `local.api_alarms` in `infra/envs/stage/alarms.tf`, and add:

```hcl
moved {
  from = aws_cloudwatch_metric_alarm.api["lambda-duration"]
  to   = aws_cloudwatch_metric_alarm.forgotten_lambda_duration
}

removed {
  from = aws_cloudwatch_metric_alarm.forgotten_lambda_duration

  lifecycle {
    destroy = false
  }
}
```

2. In the same change, drop each assert in `infra/envs/stage/tests/alarms.tftest.hcl` that names the forgotten key (for `lambda-duration`, `threshold == 8000`), and keep the asserts over `values(aws_cloudwatch_metric_alarm.api)`. Otherwise `terraform test` fails with `Invalid index`.
3. Follow steps 2 to 4 of [Forget a resource](#forget-a-resource), with [Hold the runs](#hold-the-runs). **Stop** unless the reviewed plan shows `aws_cloudwatch_metric_alarm.forgotten_lambda_duration` as `forget`, moved from `aws_cloudwatch_metric_alarm.api["lambda-duration"]`, the other three alarms with no change, and `0 to destroy`.
4. To delete it from AWS too, the maintainer deletes the unmanaged alarm in the console after that apply. A later pull request may drop the two blocks once every state that held the alarm has applied them.

## Stop managing all four alarms

1. Forget or delete all four first (as above, one pull request).
2. In a reviewed pull request based on the current `main`, remove the alarm permissions of the CI role. The three statements `ReadApiAlarms`, `WriteApiAlarms` and `TagApiAlarms` are the whole managed policy `stage-certlab-ci-deploy-alarms`, so its document and attachment go too, in the same change:
   1. In `infra/modules/github-oidc/main.tf`, delete `data "aws_iam_policy_document" "alarms"` and the `"alarms"` key of `local.ci_policy_documents`, and forget the attachment as in [Forget one alarm](#forget-one-alarm): a `moved` from `aws_iam_role_policy_attachment.ci["alarms"]` to `aws_iam_role_policy_attachment.forgotten_alarms`, and a `removed` of that address with `destroy = false`.
   2. In `infra/envs/stage/imports.tf`, delete `"alarms"` from the attachment import list.
   3. In `infra/envs/stage/tests/database-parameters.tftest.hcl`, delete `data.aws_iam_policy_document.alarms` from the list of CI documents.
   4. In `scripts/test/test-stage-ci-policy.sh`, delete the `ReadApiAlarms`, `WriteApiAlarms` and `TagApiAlarms` entries of `expected` (keep the state and `iam:PassRole` entries), delete the altered copy `an alarm with actions`, and point `a lost statement` at another policy, such as `stage-certlab-ci-deploy-migration`. In `scripts/test/fixtures/stage-ci-inline-policy-before-lab-66.json`, delete the same three statements, so the union check compares with the reviewed removal. Keep the other checks, such as the state scope and `iam:PassRole`.
   5. Run `scripts/test/test-stage-ci-policy.sh` and `scripts/validate-terraform.sh`.
3. Apply it in the order console, then merge, with [Hold the runs](#hold-the-runs): in the console, detach `stage-certlab-ci-deploy-alarms` from `stage-certlab-ci-deploy` and delete it, then merge. The push run stops at `Plan guard` (forget on push). Dispatch without apply: **stop** unless the plan shows only `module.github_oidc.aws_iam_role_policy_attachment.forgotten_alarms` as `forget`, moved from `aws_iam_role_policy_attachment.ci["alarms"]`, and `0 to destroy`. Then dispatch with apply and that digest, and [verify the policy](stage-oidc.md#verify-the-policy-in-the-console) (six managed policies). Never restore an older policy document: it would drop permissions added since.
