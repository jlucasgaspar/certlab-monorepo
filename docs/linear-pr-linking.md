# Linear and pull request linking

How a pull request relates to its Linear issue, and when merging it closes the issue. The native GitHub–Linear integration does the work; no custom bot or workflow is needed.

## Rule

The PR body carries one explicit relation line. Commit references do not decide the outcome.

| Pull request                                                                  | PR body line                | Linear relation | On merge                     |
| ----------------------------------------------------------------------------- | --------------------------- | --------------- | ---------------------------- |
| Final: delivers every acceptance criterion and every external or manual step  | `Fixes LAB-123`             | `closes`        | Issue moves to `Done`        |
| Partial: more PRs, manual steps or evidence are still pending                 | `Contributes to LAB-123`    | `contributes`   | Issue status does not change |

- `Closes` and `Resolves` also close, but use `Fixes` so every PR reads the same way.
- Do not use `Refs:` in a PR body. It is a non-closing keyword and overrides the link inferred from the branch name or title.
- Keep the issue key in the PR title and the `lab-<number>-<short-description>` branch name.
- Commit bodies may keep `Refs: LAB-123`. That is a commit reference only; the PR body line is what decides.

## Multiple pull requests per issue

- Exactly one PR closes the issue: the last one, once nothing is pending.
- Every earlier PR uses `Contributes to`, and its Summary says what is still pending.
- Do not use `Fixes` in a partial PR to get an early `Done`. Move the status by hand if the issue is really done and no PR remains.

## Manual or external steps

When the issue also needs steps outside the repository (for example in AWS):

1. Open the PR that delivers the repository change with `Contributes to`, and list the pending steps in the Summary.
2. Run the steps and record sanitized evidence in the issue.
3. Close the issue with a final PR that carries the evidence and `Fixes`, or move it to `Done` by hand when no PR is left.

## Team automation settings

The rule follows how the Linear GitHub integration reads the PR body: an explicit non-closing word such as `Refs:` downgrades the relation to `contributes`, and a line that is not a magic word leaves the relation inferred from the branch and title. The observations behind the rule are archived in Linear (LAB-26; see [where to find them](../README.md#project-history-and-archived-records)).

Team automation settings (Linear → Team settings → Workflows & automations → Pull request and commit automations) must be confirmed by the maintainer; an agent does not change them. Record only the sanitized result: the `On PR open`, `On PR review` and `On PR merge` targets for the CertLab team, and whether any rule is specific to `main`.

## Recovery when a merged PR did not close the issue

1. Check the relation shown on the issue (`closes` or `contributes`) and the PR body line.
2. If the PR was final and the work is complete, move the issue to `Done` by hand and add a comment with the PR link and the reason.
3. Do not reopen, edit or rewrite the merged PR or its history.
4. If the PR was partial, nothing is wrong. Follow the multiple-PR procedure above.
5. If a final PR used `Fixes` and still did not close, report it to the maintainer with the sanitized evidence; do not add a custom automation.
