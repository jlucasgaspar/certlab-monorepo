---
name: github-actions-run-listing
description: List the runs of a GitHub Actions workflow that are not completed, with a paginated query that fails closed, before a destructive action such as deleting resources. Use to confirm that no run is active, queued or pending.
---

# GitHub Actions run listing

> **Repository paths.** Links here are relative to this skill's folder in a clone of `certlab-monorepo`. In an installed copy outside the clone, open each `../../<path>` link as `<path>` from the root of your clone.

Confirm, before a destructive action, that no run of the workflow is active, queued or pending. The check must be complete and fail closed: an error or incomplete data counts as a failure.

## Steps

1. **Identify the target.** Confirm `OWNER/REPO` and the workflow file (for example `deploy.yml`) with `gh workflow list --repo OWNER/REPO`. Do not guess the name from a branch or a title.
2. **Capture the count with a paginated query**, in bash or zsh, and test it before the action:

   ```sh
   set -o pipefail
   count="$(gh api --method GET --paginate --slurp \
     'repos/OWNER/REPO/actions/workflows/WORKFLOW_FILE/runs?per_page=100' \
     | jq -e 'if type == "array" and length > 0
         then [.[].workflow_runs[] | select(.status != "completed")] | length
         else error("no pages") end')" &&
     [ "$count" = 0 ] && echo 'No run is active: the action may start.'
   ```

   The action goes only after the last `&&`. A read error, empty output, `[]`, a page without `workflow_runs` or any count other than `0` stops it.

   - `--paginate` reads every page and `--slurp` joins them; without `--slurp` the count is wrong.
   - Filter on `status != "completed"`, not on a fixed list: `queued`, `in_progress`, `waiting` and `pending` all count, and `pending` (waiting for concurrency) is easy to miss.
   - `gh run list` returns at most 100 runs; use it only for a quick look.
   - In fish or another shell, run the block inside `bash -c '...'`.
3. **Treat an error as a failure.** Continue only when the read succeeded and `[ "$count" = 0 ]` passed. Chain the destructive action after that test with `&&`, never `;`, and never after the query alone: `pipefail` does not test the count.
4. **More than zero:** list the runs with status and event (no URLs, IDs or commit data unless needed) and decide with the owner whether to wait or cancel. Never cancel a run yourself to unblock the action.
5. **Act only on `0`,** and repeat the query right before the action if time passed.

[`docs/stage-api-deploy.md`](../../docs/stage-api-deploy.md#delete-and-recreate-a-resource) uses a variant without a pipe that prints each run that is not completed and works the same in fish.

## When you change the query

- Simulate a second page with 1 `pending` run after 100 completed ones, empty output, `[]` and a read error: none may reach the action. A valid page with zero active runs must release it.
- A missing workflow must exit non-zero, not print `0`.

## Report

One line with the count, the repository, the workflow file and the exit code, then whether the action is released or blocked and why. If the query failed, say the check was not done; never say the count is zero.
