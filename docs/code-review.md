# Code review

Complete the review locally on the exact PR head. Require evidence for each acceptance criterion and each materially risky path touched by the change. Put confirmed blockers in GitHub review conversations on the relevant lines or files. Keep optional suggestions and the overall verdict in the review summary.

## Review locally

1. Read the Linear issue, its acceptance criteria and the PR description. Record the base and head SHAs from GitHub. Inspect the merge-base diff in a clean local checkout at the head SHA. Use the [architecture](design.md), [accepted decisions](adr/README.md), and [repository security rules](repository-security.md) as references.
2. Trace the changed behavior from its normal entry point to each affected caller, stored record, or external response. Check supported inputs, boundary cases, compatibility with existing data and clients, and failures at each step that can leave partial state.
3. Make a separate pass over the risk areas below. Inspect the relevant assertions and fixtures as well as the implementation. For each material path, identify what proves it works and which behavior would fail if the change were wrong.
4. Run the local checks that exercise those paths. Use disposable fixtures for database tests and local or mocked checks for infrastructure. Inspect the CI and automated review results for the same SHA. Report which checks ran, which passed, and which evidence is still missing.

### Risk areas

| Area | Verify when affected |
| --- | --- |
| API and shared contracts | Callers handling success and error responses, status codes, headers, validation at boundaries, and clients using the previous contract. |
| Auth, permissions, and privacy | Authorization at the entry point, isolation between users, the effective scope of database or IAM grants, and sensitive values in responses, errors, or logs. |
| Data and migrations | How existing records are handled, who can read and write, transaction boundaries, what persists after a partial failure, and what happens on retry or concurrent runs. |
| Deploys, infrastructure, and CI | The actual plan and apply sequence, destructive changes, least-privilege permissions, skipped or stale checks, and the documented recovery procedure. |
| Tests and runbooks | The path the test really executes, whether the assertions catch the regression, whether a skip can look like success, and whether the commands and expected results match the implementation. |

### Review verdict

- **Corrections required** when a confirmed finding requires a fix. Explain the scenario, the violated requirement or assumption, and the effect.
- **Evidence required** when a material risk or acceptance criterion remains unverified. State exactly what would establish it and who can supply that evidence. Keep a review thread open when the gap maps to a changed line or file.
- **Local review complete** when the acceptance criteria and material risks are accounted for, the relevant local checks passed, and blockers are closed for the reviewed SHA. Report CI, automated review, and post-deploy validation separately.

An automated verdict and green CI are supporting evidence. Inspect the paths the checks cover before recording a verdict. A confirmed defect with material impact requires a fix even when every current test passes. Keep speculative findings and style preferences out of blocking conversations.

## Finding severity

| Severity     | Treatment                                                           | Example                                                                  |
| ------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| **Critical** | Blocks the merge.                                                   | Broken authorization exposes accounts, or a migration can destroy data.  |
| **High**     | Blocks the merge.                                                   | A regression breaks an existing API contract or a required workflow.     |
| **Medium**   | Blocks when it affects acceptance criteria or creates material risk. | An omitted restart case can leave a migration only partly applied.       |
| **Low**      | Optional. Include it in the summary if it is worth mentioning.        | A clearer name would make an already correct condition easier to read.    |

Every finding that requires a fix is blocking. Explain the impact when a Medium finding blocks. Keep formatting and other mechanical checks in [CI](ci.md).

## Post the review on GitHub

The author notifies the reviewer that the PR is ready. The reviewer publishes feedback in the PR and sends the maintainer the review link. The maintainer directs the author to make corrections. Keep the review and its follow-up in the GitHub conversations.

1. Verify the head SHA again before posting. In **Files changed**, start a review and add one comment for each blocker. Anchor it to the relevant line or changed file. Reuse an existing conversation if it already covers the same finding.
2. Submit the review as **Comment** when reviewing under the PR author's account. Unresolved review conversations block merges to `main` under the [branch protection rules](ci.md#branch-protection). A general comment or review summary provides a record but opens no conversation to resolve.
3. In the summary, record the reviewed SHA, the verdict, checks run, and any validation still pending. Keep optional suggestions here. When there are no blockers, the summary is enough.

Start each finding with its severity and a short title. Include the affected condition, evidence, the resulting impact, and the requested correction. Write public comments in English. For sensitive findings, use an authorized private channel and keep the public record free of sensitive details.

Example inline comment:

> **High · Preserve the response contract for existing clients**
>
> This route now returns `200` with an error body where its published contract specifies `404`. Existing callers branch on the status and will treat the error as success. Preserve the `404` and assert the status in the route test.

## Verify the fix

The author replies in the original conversation with the fix and its SHA. The reviewer checks the latest head, reruns relevant validation, and confirms the finding can be resolved. Keep the conversation open until the fix is verified or the maintainer accepts a documented exception. Record the review result against the latest SHA. Official approval and merge remain with the maintainer.

## Optional focused pass with Codex

Use the local review procedure above for the verdict. An extra Codex pass is useful when it can focus on a specific contract or failure path. From the verified checkout, set `base_sha` and `head_sha` to the recorded PR commits, then run a focused prompt:

```sh
codex exec --sandbox read-only "Review the Git diff from the merge base of ${base_sha} and ${head_sha} through ${head_sha}. Read the surrounding code and callers. Focus on the changed permission boundaries, compatibility with existing data, and the state left after failure or retry. Report only actionable findings with severity, file and line, triggering condition, and impact. Separately list material questions that the code alone cannot answer."
```

Adapt the focus to the PR. Use a checkout and inputs free of secrets and private workspace data. Verify any returned finding yourself, then run the relevant checks locally before publishing a verdict. [Codex CLI review guidance](https://developers.openai.com/cookbook/examples/codex/build_code_review_with_codex_sdk)
