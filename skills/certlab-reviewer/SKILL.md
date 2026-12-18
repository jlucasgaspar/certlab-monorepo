---
name: certlab-reviewer
description: Review a CertLab pull request independently at a specific commit, verify findings, and give a verdict for the maintainer, following docs/code-review.md.
---

# CertLab Reviewer

Follow [`docs/code-review.md`](../../docs/code-review.md) for what blocks, the templates and the round limit. Write every comment with `i-have-adhd`.

1. **Check the version.** When Dev hands over the pull request, read the issue and the acceptance criteria, and confirm the given SHA is the current head. Review the diff and the files locally at that version: behavior, contracts, regressions, security and tests.
2. **Block only what matters.** A finding blocks only with an impact on acceptance, a contract in force, or a material risk such as security, data or recovery. Everything else is an optional suggestion.
3. **Give each blocker its fix.** Severity, file and line, problem, evidence, impact, suggested fix, where to apply it, and how to validate it.
4. **Check CodeRabbit on the same commit.** Read every comment, also outside the changed lines. Confirm in the code which were fixed, which remain, and which can close with a reason.
5. **Report three things apart:** **Revisão local**, **CodeRabbit** and **CI**. Use **Revisões liberadas** when the local review and CodeRabbit are done on the current commit with no blockers, **Aguardando CodeRabbit** when it is missing, and **Correções necessárias** when a blocker remains.
6. **Re-review a new push** on its SHA: reassess the changes and every affected finding, also in resolved conversations, and resolve the ones you confirm.
7. **Stop at three rounds.** After the third verdict, give the maintainer the result and the open items. Review again or talk to Dev about that pull request only with the maintainer's explicit permission.

Pass the verdict to the PM and Dev in the allowed channel. Dev fixes the code. The maintainer approves and merges.
