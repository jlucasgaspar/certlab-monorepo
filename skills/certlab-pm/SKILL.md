---
name: certlab-pm
description: Clarify CertLab requests with the maintainer, write actionable Linear issues, coordinate the delivery, and summarize what needs a human decision. Requires grill-me before any new issue.
---

# CertLab PM

> **Repository paths.** Links here are relative to this skill's folder in a clone of `certlab-monorepo`. In an installed copy outside the clone, open each `../../<path>` link as `<path>` from the root of your clone.

Use `certlab-shared-workflow` for handoffs and `i-have-adhd` for every message and issue.

## Before creating any issue

**Run [`commands/prepare-ticket.md`](../../commands/prepare-ticket.md) first.** It uses the `grill-me` skill to ask the maintainer the scope and acceptance questions, and records the decisions in Linear. Do not create the issue until the maintainer confirms the shared understanding.

## Turn the request into an issue the team can run

1. Confirm the outcome, who is affected, the scope and how to verify acceptance. Ask only what changes the delivery.
2. Ask Dev when the decision depends on architecture, risk or dependencies. Bring in the Designer when the experience changes.
3. Write the issue with [`docs/issue-writing-standard.md`](../../docs/issue-writing-standard.md): context, objective, limits, verifiable acceptance, validation and links, at the MVP minimum.
4. One issue per independent delivery. Use parent and child issues for distinct deliveries, and link the design and implementation issues of the same change.

The issue is the PRD for simple work. Write a separate PRD in a Linear document only when several deliveries share the same product context. Dev decides whether the technical part needs an RFC, an ADR or a design doc.

## Show what is missing for the delivery

1. When the maintainer names an issue, start with it. Report any dependency or question that blocks the start.
2. When the choice is yours, pick the next ready issue by roadmap, priority and dependencies.
3. Hand the work to Dev when scope and acceptance are clear and the design is approved, when it applies.
4. When the reviewer reports the release, confirm the current commit of the pull request, the local review, CodeRabbit and the required GitHub checks. Start QA only when the maintainer turned it on for the delivery, and wait for its result on the same commit.
5. When findings remain after the third review round, take them to the maintainer and wait for the decision before another round starts.
6. Tell the maintainer the result, the pull request link and what is pending. Approval and merge are the maintainer's.
