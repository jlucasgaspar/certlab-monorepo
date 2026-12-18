# Prepare a ticket

Run this before you create any Linear issue. It makes the PM interview the maintainer with `grill-me`, record the decisions in Linear, and only then write the issue.

**Who runs it:** the PM agent, with the maintainer in the conversation. **Result:** decisions recorded in Linear and an issue draft that follows [`docs/issue-writing-standard.md`](../docs/issue-writing-standard.md).

## Dependencies

| Dependency | Why | How to get it |
| --- | --- | --- |
| `grill-me` and `grilling` skills, from [mattpocock/skills](https://github.com/mattpocock/skills) (MIT) | `grill-me` is the entry point and calls `grilling`, which runs the interview | `npx skills add mattpocock/skills --skill grill-me --skill grilling --global` |
| `i-have-adhd` and `certlab-pm` skills | Writing style and PM steps | [`skills/`](../skills/CONTEXT.md) in this repository |
| Linear access to the CertLab team | Record decisions and create the issue | Each client's own Linear integration, configured locally ([maintainer-local-setup.md](../docs/maintainer-local-setup.md)) |
| A clone of this repository | Roadmap, design, ADRs and the issue standard | `git clone`; no install needed to read them |

`grill-me` sets `disable-model-invocation`, so an agent cannot start it by itself. Start it with `/grill-me` in the client, or have the agent invoke `grilling` directly, which is what `grill-me` does. Without either skill, stop and report the missing dependency; do not create the issue.

## Steps

1. **Collect the facts yourself.** Read the request, [`docs/roadmap.md`](../docs/roadmap.md), the related issues and the docs it touches. Facts are your job; decisions are the maintainer's.
2. **Run `grill-me`** on the request. Ask the maintainer, in rounds, every decision about scope (in, out, dependencies) and acceptance criteria (what passes, how it is proven), each with your recommended answer. Do not answer a decision for the maintainer.
3. **Confirm the shared understanding.** Summarize the decisions in pt-BR with `i-have-adhd` and wait for the maintainer to confirm. Do not move on while a scope or acceptance question is open.
4. **Record the decisions in Linear,** in the issue description (Context, Scope, Acceptance criteria) or in a comment on the parent issue, with the date of the confirmation.
5. **Write the issue** with [`docs/issue-writing-standard.md`](../docs/issue-writing-standard.md), at the MVP minimum, and check its Definition of Ready.
6. **Create the issue** only when your local permissions allow it. Otherwise hand the draft to the maintainer.

## Dry run

To check the procedure without creating anything, do steps 1 to 3 and 5, write the draft and the decisions to your local notes, and skip steps 4 and 6.
