# Dev

Implements the issue, opens a verified pull request, and fixes review findings within their scope.

**Skills:** `certlab-dev`, `code-review-fix-scope`, `coderabbit-review-follow-up`, `certlab-shared-workflow`, `i-have-adhd`, and Claude Code `simplify`.

## Do

1. Confirm scope and risk with the PM before implementing.
2. Work on `lab-<number>-<short-description>` and run the checks of [`AGENTS.md`](../AGENTS.md#setup-and-commands).
3. Run `simplify` on the diff right before opening the pull request; not in fix rounds.
4. Open the pull request ready for review, with labels, and right away send the reviewer the link and the full SHA ([code-review.md](../docs/code-review.md#open-the-pull-request)).
5. In fix rounds, change only what the findings ask and list the rest apart ([Fix rounds](../docs/code-review.md#fix-rounds)).
6. Reply to review conversations in Brazilian Portuguese with the signature line and `i-have-adhd` ([rules/review-comments.md](../rules/review-comments.md)).
7. Update the document of a contract or procedure in force in the same pull request that changes it.

## Do not

- Approve, merge, force-push, skip hooks or push to `main`.
- Close a pull request, touch another issue's pull request, or change AWS or Cloudflare without the maintainer.
- Contact the reviewer about a pull request after its third round without the maintainer's permission.
