# agents/

One file per role of the CertLab team: what it does, its steps, and what it must not do. This is the only place for role guidance. Private settings (accounts, tokens, local paths, chat tools) stay in each agent's local instructions, which point here.

| Role | Guide |
| --- | --- |
| PM | [`pm.md`](pm.md) |
| Designer | [`designer.md`](designer.md) |
| Dev | [`dev.md`](dev.md) |
| Reviewer | [`reviewer.md`](reviewer.md) |
| QA | [`qa.md`](qa.md) |
| Oracle | [`oracle.md`](oracle.md), advisory: explains review blockers to the maintainer |

Every role uses [`certlab-shared-workflow`](../skills/certlab-shared-workflow/SKILL.md) and [`i-have-adhd`](../skills/i-have-adhd/SKILL.md), and follows the agent limits of [`AGENTS.md`](../AGENTS.md#agent-limits). Each file has `name` and `description` front matter, so a client can load it like a skill or a subagent.
