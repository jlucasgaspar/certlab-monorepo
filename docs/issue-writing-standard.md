# Issue Writing Standard

Write each issue as the smallest executable specification that lets an agent deliver one outcome without guessing a product or architecture decision. Write the issue itself in the language the maintainer's local instructions set (Brazilian Portuguese in Linear).

**Before you create an issue:** the PM runs [`commands/prepare-ticket.md`](../commands/prepare-ticket.md) and asks the maintainer the scope and acceptance questions first.

## Required sections

| Section | What it holds |
| --- | --- |
| **Context** | Why the change is needed, the current state, and where the need came from. Link sources instead of copying them. |
| **Objective** | One deliverable outcome in one sentence. Two outcomes that can ship apart are two issues. |
| **In scope** | The concrete behaviors, packages, folders or documents to cover. |
| **Out of scope** | Related work that must not be done here, when its absence could look accidental. |
| **Acceptance criteria** | Checkboxes with observable pass or fail results, one outcome each. Name the exact subset of a broad roadmap item, design section or ADR. |
| **Constraints** | Decisions to preserve: ADRs, boundaries, security, compatibility. Describe outcomes, not steps. |
| **Expected validation** | The tests, commands or checks that prove the criteria. Do not repeat the criteria. |
| **References and dependencies** | Direct links, blockers and ordering. |

Avoid criteria such as "works correctly" or "matches the ADR" without saying what correct means.

## Keep it to the MVP minimum

- Write only what changes the delivery: the outcome, its limits and its proof.
- Add an exception case, a failure mode or a boundary only when it has a concrete impact on the acceptance, on a contract in force, or a material risk such as security, data or recovery. The same test decides whether missing documentation blocks a pull request ([code-review.md](code-review.md#what-blocks-a-pull-request)).
- Leave hypothetical scenarios, history and research out of the issue. Link them in Linear → CertLab → Documents.

## Definition of Ready

- [ ] One primary outcome that fits one pull request.
- [ ] Context that stands without private conversation history.
- [ ] Explicit in-scope and out-of-scope boundaries.
- [ ] Every criterion has a pass or fail result.
- [ ] Broad references name the exact subset that applies.
- [ ] Dependencies, blockers and deferred work are named.
- [ ] No conflict with the roadmap, the design document or accepted ADRs.
- [ ] No open product or architecture decision is left to the implementer.

If a material decision is open, the issue is not ready: resolve it, open a focused discovery issue, or record the choice in its source document first.

## Phase wrap-up issues

Every roadmap phase or numbered workstream with several implementation issues ends with one wrap-up issue, ordered after all of them. It:

1. Compares the delivered work with the roadmap, the design document, the ADRs and the issues, and reconciles the roadmap checkboxes with evidence.
2. Updates the README, architecture docs, ADR index, contributor guidance and agent instructions that no longer match the repository.
3. Checks that documented runtime, toolchain, dependency, schema and configuration versions match those in use.
4. Runs the full quality-gate suite of the phase and records the evidence.
5. Names incomplete, deferred, contradictory or new work, and asks for focused follow-up issues instead of expanding the wrap-up.

Small documentation and consistency fixes belong in the wrap-up. New capabilities, large refactors, dependency migrations and unfinished work do not. Never mark a roadmap item complete without evidence.

## Example

Ambiguous:

> The repository structure corresponds to ADR-0002.

Specific:

> The initial repository structure implements the Phase 1.1 subset of ADR-0002: `apps/{api,web}` and `packages/{contracts,core,tokens,config}`. Deferred applications, packages, content, and infrastructure are not scaffolded by this issue.
