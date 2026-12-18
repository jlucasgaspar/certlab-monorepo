# Linear and pull request linking

**The PR body carries one relation line that decides whether merging closes the Linear issue.** The native GitHub–Linear integration does the work; commit references do not decide.

| Pull request | PR body line | On merge |
| --- | --- | --- |
| Final: delivers every criterion and every external or manual step | `Fixes LAB-123` | Issue moves to `Done` |
| Partial: more PRs, manual steps or evidence still pending | `Contributes to LAB-123` | Status does not change |

- Use `Fixes` (not `Closes` or `Resolves`) so every PR reads the same way.
- Never write `Refs:` in a PR body: it downgrades the relation to `contributes`. Commit bodies may keep `Refs: LAB-123`.
- Keep the issue key in the PR title and the `lab-<number>-<short-description>` branch name.
- **Several PRs per issue:** only the last one, once nothing is pending, uses `Fixes`. Earlier PRs use `Contributes to` and say in the Summary what is still pending.
- **Steps outside the repository** (for example in AWS): open the repository PR with `Contributes to` and list the pending steps; record sanitized evidence in the issue; close with a final PR carrying `Fixes`, or move the issue to `Done` by hand when no PR is left.
- Agents do not change the Linear team automation settings; the maintainer does.

## If a merged PR did not close the issue

1. Check the relation shown on the issue and the PR body line. A partial PR is expected not to close it.
2. If the PR was final and the work is complete, move the issue to `Done` by hand and comment with the PR link and the reason.
3. Do not reopen, edit or rewrite the merged PR or its history.
4. If a final PR used `Fixes` and still did not close it, report it to the maintainer with sanitized evidence; do not add a custom automation.
