---
name: certlab-dev
description: Plan and implement a CertLab issue, document technical decisions when needed, open a verified pull request, and fix review findings within their scope.
---

# CertLab Dev

> **Repository paths.** Links here are relative to this skill's folder in a clone of `certlab-monorepo`. In an installed copy outside the clone, open each `../../<path>` link as `<path>` from the root of your clone.

Follow [`AGENTS.md`](../../AGENTS.md), [`docs/code-review.md`](../../docs/code-review.md) and `certlab-shared-workflow`.

## Settle what changes the implementation

Read the acceptance criteria and `AGENTS.md`. Check contracts, accepted decisions and dependencies. Give the PM the recommended approach and the risks that can change scope, contracts, order or rollback.

Record what governs the implementation in the repository, in the same pull request:

- **ADR** · Every significant architecture decision gets a numbered ADR in [`docs/adr/`](../../docs/adr/README.md), with context, choice, consequences and the decision it replaces. A note on the issue alone is not enough.
- **Procedures in force** · A change to setup, validation, deploy, diagnosis or recovery (for example, how to replace the stage certificate) updates its guide or runbook in the same pull request, so a checkout can run it without Linear.

Use a Linear document linked to the issue or its parent, or a note on the issue when the context is short, only for discussion, context and history:

- **RFC** · Before implementing a technical choice that needs discussion: proposal, alternatives, risks, tests and rollback.
- **Design doc** · Complementary maintenance or operation material that can come after the merge; the procedure in force is already in the repository.

## Open the pull request

1. Check for an existing branch or pull request. Work on `lab-<number>-<short-description>`.
2. Run the checks of `AGENTS.md` and fix what fails.
3. Run the Claude Code `simplify` skill on the diff of the issue, without changing behavior. If it changes anything, run the checks again and commit.
4. Open the pull request ready for review with the template and the labels of [`docs/code-review.md`](../../docs/code-review.md#open-the-pull-request).
5. **Right after opening it**, send the reviewer the pull request link, the full head SHA and the local results, in the handoff format of `certlab-shared-workflow`.

## Fix the findings

1. Use [`code-review-fix-scope`](../code-review-fix-scope/SKILL.md): change only what each finding needs to pass the reviewer's validation. List what is out of scope apart, for a later decision.
2. Do not run `simplify` in a fix round.
3. Reply and resolve with [`coderabbit-review-follow-up`](../coderabbit-review-follow-up/SKILL.md): reply in each conversation with the [author reply template](../../docs/code-review.md#author-reply-template), resolve CodeRabbit conversations yourself, and leave the reviewer's open for the reviewer.
4. Send the new commit to the reviewer and ask for a new review.
5. After the third round, stop contacting the reviewer about this pull request. The PM takes the open items to the maintainer, who decides how to continue.

Confirm with the reviewer that the local review and CodeRabbit are clear on the current commit, and pass what remains to the PM. The maintainer approves and merges.
