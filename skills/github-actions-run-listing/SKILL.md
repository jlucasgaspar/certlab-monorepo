---
name: github-actions-run-listing
description: List the runs of a GitHub Actions workflow that are not completed, with a paginated query that fails closed, before a destructive action such as deleting resources. Use to confirm that no run is active, queued or pending.
---

# GitHub Actions run listing

Confirm, before a destructive action, that no run of the workflow is active, queued or pending. The check must be complete and fail closed: an error or incomplete data counts as a failure.

## Steps

1. **Identify the target.** Confirm `OWNER/REPO` and the workflow file (for example `deploy.yml`) with `gh workflow list --repo OWNER/REPO`. Do not guess the name from a branch or a title.
2. **Run the paginated query**, in bash or zsh:

   ```sh
   set -o pipefail
   gh api --method GET --paginate --slurp \
     'repos/OWNER/REPO/actions/workflows/WORKFLOW_FILE/runs?per_page=100' \
     | jq '[.[].workflow_runs[] | select(.status != "completed")] | length'
   ```

   - `--paginate` reads every page and `--slurp` joins them; without `--slurp` the count is wrong.
   - Filter on `status != "completed"`, not on a fixed list: `queued`, `in_progress`, `waiting` and `pending` all count, and `pending` (waiting for concurrency) is easy to miss.
   - `gh run list` returns at most 100 runs; use it only for a quick look.
   - In fish or another shell, run the block inside `bash -c '...'`.
3. **Treat an error as a failure.** Continue only when the command exits 0 and prints exactly `0`. Empty output is a read failure, not zero. Chain the destructive action with `&&`, never `;`.
4. **More than zero:** list the runs with status and event (no URLs, IDs or commit data unless needed) and decide with the owner whether to wait or cancel. Never cancel a run yourself to unblock the action.
5. **Act only on `0`,** and repeat the query right before the action if time passed.

[`docs/stage-api-deploy.md`](../../docs/stage-api-deploy.md#delete-and-recreate-a-resource) uses a variant without a pipe that prints each run that is not completed and works the same in fish.

## When you change the query

- Simulate 100 completed runs followed by 1 active one: the count must be `1`.
- A missing workflow must exit non-zero, not print `0`.

## Report

One line with the count, the repository, the workflow file and the exit code, then whether the action is released or blocked and why. If the query failed, say the check was not done; never say the count is zero.
