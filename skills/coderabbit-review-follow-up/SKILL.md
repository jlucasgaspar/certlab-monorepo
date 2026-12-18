---
name: coderabbit-review-follow-up
description: Answer CodeRabbit or team reviewer findings on a CertLab pull request. Fix, reply in the conversation with the SHA and the evidence, resolve only CodeRabbit conversations, and ask for a new review when it applies.
---

# Review follow-up

> **Repository paths.** Links here are relative to this skill's folder in a clone of `certlab-monorepo`. In an installed copy outside the clone, open each `../../<path>` link as `<path>` from the root of your clone.

Decide what to change with `code-review-fix-scope` first. Write every reply with `i-have-adhd`, in Brazilian Portuguese, opening with the author signature line of [`docs/code-review.md`](../../docs/code-review.md#write-comments-that-are-easy-to-act-on). The `@coderabbitai review` comment stands alone, without the signature.

## Steps

1. **List the open conversations** with `gh api graphql`, reading `reviewThreads` (`id`, `isResolved`, `isOutdated`, `path`, `line`, author and first comment).
2. **Fix and check.** Run the local checks before the commit (formatting, commit lint, hygiene, `git diff --check`). In checks you write: fail on an empty or missing value instead of passing, test the exact success condition and fail on anything else, try the main cases with simulated input before the push, and confirm in the official documentation any number or status the text states.
3. **Push** to the issue branch with the authorized account. Never approve on GitHub.
4. **Reply in each fixed conversation** with the [author reply template](../../docs/code-review.md#author-reply-template): the SHA, what changed and why, what stayed the same, and how it was tested.
5. **Resolve by origin:**
   - **CodeRabbit:** resolve it with `resolveReviewThread` right after the reply. Replying does not resolve it, and the merge needs every conversation resolved.
   - **Team reviewer:** leave it open. The reviewer revalidates on the new SHA and resolves it.
6. **Ask for a new review:** comment `@coderabbitai review` on the pull request for CodeRabbit findings; the team reviewer reassesses in the next round without it.
7. **Not fixing a finding:** reply with the reason and leave it open for the maintainer. Do not reopen a conversation yourself.
8. **Before the merge,** when the reviewer posts a round with zero blockers or approves, list `reviewThreads` with `isResolved: false`. Do not resolve a reviewer conversation: report each one still open, with its link, to the reviewer (who closes confirmed fixes) and to the maintainer (who closes accepted exceptions). Say the pull request is clear only when zero conversations are open.

Follow the new review and CI only when the user asks. At the end, report what is still pending.

## Rules

- Always reply inside the finding's conversation, never in a general comment.
- When a doc fix changes a value that the pull request body quotes, update the body too.
- A new commit can dismiss approvals: tell the user, without working around the rule.
- No secret values, webhook URLs, internal IDs or personal data in comments or the pull request.

## Check

`reviewThreads` shows the fixed CodeRabbit conversations resolved and the reviewer's open with your reply, the pull request head matches the fix SHA, and, for CodeRabbit findings, an `@coderabbitai review` comment follows the last push.
