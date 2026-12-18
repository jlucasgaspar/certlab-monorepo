---
name: code-review-fix-scope
description: Limit the fix of any code review (team reviewer, CodeRabbit, QA or a person) to exactly what makes each finding pass revalidation, no less and no more. Use before editing code, tests or docs to address review findings on a pull request, together with coderabbit-review-follow-up to reply and resolve.
---

# Scope of a review fix

> **Repository paths.** Links here are relative to this skill's folder in a clone of `certlab-monorepo`. In an installed copy outside the clone, open each `../../<path>` link as `<path>` from the root of your clone.

**Rule:** for each finding, do only what it needs to pass the reviewer's revalidation. No less, no more.

- **Less** leaves out something the finding asks. It comes back next round.
- **More** is any line the finding does not ask for. It enters the reviewed diff and creates new findings.

This skill decides **what** to change. Each reviewer's ritual (commit, reply, resolve, new review request) is in `coderabbit-review-follow-up` and [`rules/code-review.md`](../../rules/code-review.md).

## Steps

1. **List the findings.** Read the open conversations (`reviewThreads`) and the findings that are only in the review body. Number them (A1, A2…) with file and line.
2. **Turn each finding into an acceptance checklist,** copied from its text without interpretation: each sentence that asks for an action, the expected result, and the scenario the reviewer reproduced. Each becomes a checkable line (A1.1, A1.2…). Add none of your own. When the finding suggests a fix, follow it; take another path only when the suggestion misses an item or contradicts the issue, and explain why in the reply.
3. **Check the issue's acceptance first.** If an item changes an acceptance criterion or a recorded decision, stop and ask the user, with the item, the current criterion and your recommendation.
4. **Fix each item with the smallest change.** Touch only what the finding points to. When it says "apply also to…", apply it to the listed places, and only those.
5. **Prove each item before committing.** Point to the diff line that meets it, and rerun the reviewer's scenario when there is one. An item without proof does not pass: go back to step 4.
6. **Align what the fix contradicts.** Find text or code in the same file that would now say the opposite (a summary, a table, a shortcut). Change only enough to remove the contradiction, and list it in the reply as part of the finding.
7. **Cut the excess.** Map each hunk of `git diff` to a checklist item or a step 6 alignment. Anything else leaves the diff, except the minimum a repository check needs (formatting, types, imports).
8. **Close the round in one commit** that names the findings. Run the local checks. In each reply, list the items and the proof of each.

## Never in the commit

- Refactors, renames, rewritten comments, "while I'm here".
- A similar problem the finding does not name, even in the same file.
- A "consistency" change elsewhere that does not contradict the fix.
- Tests beyond what proves the checklist.
- `simplify` or style cleanup, including its findings.
- Findings of another reviewer: each reviewer has its own commit and round.

Anything worth fixing outside the checklist goes in a separate list for the user ("out of scope, not changed"), with the file and one sentence.

## When not to fix

- **False positive, or a finding against the acceptance or a recorded decision:** reply with the reason and the reference, and leave the conversation open for the user.
- **The fix needs a large change or belongs to another issue:** reply with the proposal and leave it open.

## Check

- Every checklist item has a diff line and a proof.
- Every diff hunk has an item or a step 6 alignment.
- Every finding has the fix SHA, a reason not to fix, or a question to the user.
- The answer to the user lists the findings fixed, the ones not fixed with the reason, and what stayed out of scope.
