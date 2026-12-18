# Open a pull request

**Run this as the author when the issue's change is ready for review.** Needs `gh` signed in with write access and the Claude Code `simplify` skill.

1. Work on `lab-<number>-<short-description>`. Check first that no branch or pull request exists for the issue.
2. Run the checks of [`AGENTS.md`](../AGENTS.md#setup-and-commands) and fix what fails.
3. Run `simplify` on the diff of the issue, without changing behavior. If it changes anything, run the checks again and commit. Do not run it in fix rounds.
4. Open the pull request ready for review (not draft), with the [template](../.github/pull_request_template.md). Put the issue key in the title and one relation line in the body ([`rules/linear-pr-linking.md`](../rules/linear-pr-linking.md)).
5. Label it: at least one label for the kind of change (`feature`, `enhancement`, `bug`, `documentation`, `dependencies`) and one for each affected area (`frontend`, `backend`, `infra`, `ci`, `process`, `accessibility`). When no existing [label](https://github.com/jlucasgaspar/certlab-monorepo/labels) fits, create one with a description and a color. Update the labels when the scope changes.
6. **Right after opening it**, send the reviewer the pull request link, the full head SHA and the checks that ran. If CodeRabbit skipped the review, say so ([`rules/code-review.md`](../rules/code-review.md#coderabbit)).

**Done when** the pull request is open and ready, labeled, and the reviewer has the link and the SHA.
