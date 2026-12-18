# skills/

The CertLab agent skills, one folder per skill with a `SKILL.md`. They are portable: no private paths, accounts or client-specific permissions.

| Skill | Use it for |
| --- | --- |
| [`certlab-shared-workflow`](certlab-shared-workflow/SKILL.md) | Handoffs between roles and the exact commit to check |
| [`certlab-pm`](certlab-pm/SKILL.md) | Scoping requests, writing issues, coordinating delivery |
| [`certlab-designer`](certlab-designer/SKILL.md) | Product flows and design handoff |
| [`certlab-dev`](certlab-dev/SKILL.md) | Implementing an issue and opening the pull request |
| [`certlab-reviewer`](certlab-reviewer/SKILL.md) | Independent review at a commit |
| [`certlab-qa`](certlab-qa/SKILL.md) | Acceptance tests on an isolated commit |
| [`i-have-adhd`](i-have-adhd/SKILL.md) | Every message, issue, review comment and Markdown file (MIT, see its `LICENSE`) |
| [`code-review-fix-scope`](code-review-fix-scope/SKILL.md) | Fixing review findings within their scope |
| [`coderabbit-review-follow-up`](coderabbit-review-follow-up/SKILL.md) | Replying to and resolving review conversations |
| [`github-actions-run-listing`](github-actions-run-listing/SKILL.md) | Confirming no workflow run is active before a destructive action |

**Install for a client:** link or copy a skill folder into that client's own skill directory (for example the user-level skills folder of Claude Code or Codex). Keep the installed copies outside the repository and update them from here. Third-party skills, such as `grill-me`, are not vendored: the command that needs them lists how to install them.
