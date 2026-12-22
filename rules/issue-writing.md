# Issue writing

**Write each issue as the smallest executable specification that delivers one outcome without guessing a product or architecture decision.** Write it in Brazilian Portuguese. Before creating it, the PM runs [`commands/prepare-ticket.md`](../commands/prepare-ticket.md).

## Required sections

| Section | What it holds |
| --- | --- |
| **Context** | Why, the current state, and where the need came from. Link sources instead of copying them. |
| **Objective** | One deliverable outcome in one sentence. Two outcomes that can ship apart are two issues. |
| **In scope** | The concrete behaviors, packages, folders or documents to cover. |
| **Out of scope** | Related work not done here, when its absence could look accidental. |
| **Acceptance criteria** | Checkboxes with observable pass or fail results, one outcome each. Name the exact subset of a broad roadmap item, design section or ADR. |
| **Constraints** | Decisions to preserve: ADRs, boundaries, security, compatibility. Outcomes, not steps. |
| **Expected validation** | The tests, commands or checks that prove the criteria, without repeating them. |
| **References and dependencies** | Direct links, blockers and ordering. |

Avoid criteria such as "works correctly" or "matches the ADR" without saying what correct means. Example: not "the structure matches ADR-0002", but "the structure implements the Phase 1.1 subset of ADR-0002: `apps/{api,web}` and `packages/{contracts,core,tokens,config}`".

## Keep it to the MVP minimum

- Write only what changes the delivery: the outcome, its limits and its proof.
- Add an exception case, failure mode or boundary only with a concrete impact on acceptance, a contract in force, or a material risk such as security, data or recovery. The same test decides whether missing documentation blocks a PR ([`code-review.md`](code-review.md#what-blocks)).
- Leave hypothetical scenarios, history and research out. Link them in Linear → CertLab → Documents.

## Definition of Ready

- [ ] One primary outcome that fits one pull request.
- [ ] Context that stands without private conversation history.
- [ ] Explicit in-scope and out-of-scope boundaries.
- [ ] Every criterion has a pass or fail result, and broad references name their exact subset.
- [ ] Dependencies, blockers and deferred work are named.
- [ ] No conflict with the roadmap, the design document or accepted ADRs, and no open product or architecture decision left to the implementer.

If a material decision is open, the issue is not ready: resolve it, open a focused discovery issue, or record the choice in its source document first.

## Phase wrap-up issues

Every roadmap phase or numbered workstream with several issues ends with one wrap-up issue, ordered after all of them. It:

1. Reconciles the delivered work and the roadmap checkboxes with evidence, against the design document, the ADRs and the issues.
2. Updates the README, the `CONTEXT.md` maps, architecture docs, ADR index and agent guidance that no longer match the repository, including documented versions.
3. Runs the full quality-gate suite of the phase and records the evidence.
4. Names incomplete, deferred or new work as focused follow-up issues instead of expanding the wrap-up.

Small documentation and consistency fixes belong in the wrap-up; new capabilities, large refactors and dependency migrations do not. Never mark a roadmap item complete without evidence.
