# Code review

**Block a pull request only for what matters to the MVP, and make every blocker easy to fix and to verify.**

1. A finding blocks only with one of the impacts in [What blocks](#what-blocks).
2. Every blocker says how to fix it, where, and how to prove it ([`review-comments.md`](review-comments.md)).
3. The author changes only what the findings ask ([`commands/fix-review.md`](../commands/fix-review.md)).
4. At most three review rounds per pull request ([Round limit](#round-limit)).
5. Green CI and an automated review are supporting evidence, not a verdict.

How to run it: [`commands/open-pr.md`](../commands/open-pr.md) (author), [`commands/review-pr.md`](../commands/review-pr.md) (reviewer), [`commands/fix-review.md`](../commands/fix-review.md) (author).

## What blocks

- **Acceptance.** A criterion of the Linear issue is not met or not proven.
- **Contract in force.** An API, data, deploy or procedure contract changes or breaks without its document and callers.
- **Material risk.** A plausible scenario harms security, privacy, data or the ability to deploy, diagnose or recover.

The same test applies to documentation: it blocks only when it breaks one of those three, for example a runbook step that no longer matches the script. Style, wording, hypothetical scenarios and "nice to have" detail are optional suggestions. Formatting and other mechanical checks belong to [CI](../docs/ci.md).

## Severity

| Severity | Treatment | Example |
| --- | --- | --- |
| 🔴 **Critical** (Crítica) | Blocks the merge | Broken authorization exposes accounts, or a migration can destroy data |
| 🟠 **High** (Alta) | Blocks the merge | A regression breaks an API contract or a required workflow |
| 🟡 **Medium** (Média) | Blocks only with an impact from [What blocks](#what-blocks); say which | An omitted restart case can leave a migration partly applied |
| 🔵 **Low** (Baixa) | Optional suggestion in the summary | A clearer name for an already correct condition |

## Risk score

Each round scores the whole PR (the highest scenario at the reviewed SHA, named) and each finding (its scenario if left unfixed). Severity decides whether a finding blocks; the score says how much damage it can do. Cross likelihood with impact, using the matrix adapted from [NIST SP 800-30 Rev. 1, table I-2](https://nvlpubs.nist.gov/nistpubs/Legacy/SP/nistspecialpublication800-30r1.pdf#page=86):

| Likelihood ↓ / Impact → | Very low | Low | Moderate | High | Very high |
| --- | --- | --- | --- | --- | --- |
| **Very low** | 1 | 1 | 1 | 2 | 2 |
| **Low** | 1 | 2 | 2 | 2 | 3 |
| **Moderate** | 1 | 2 | 3 | 3 | 4 |
| **High** | 1 | 2 | 3 | 4 | 5 |
| **Very high** | 1 | 2 | 3 | 4 | 5 |

Labels: `0/5` Sem risco identificado, `1/5` Muito baixo, `2/5` Baixo, `3/5` Moderado, `4/5` Alto, `5/5` Muito alto, `?/5` Evidência insuficiente (name the missing evidence). Mark a score provisional when pending evidence could change it.

## Round limit

Each PR has at most three review rounds. The first review and each re-review count; a new commit, session or channel does not reset the count. When findings remain after the third round, the reviewer reports the result and the open items, and the PM takes them to the maintainer, who decides how to continue before any other round starts.

## CodeRabbit

CodeRabbit may review a ready pull request, but in this repository it can skip the review. Report a skipped review in the handoff; the maintainer decides whether to request one. Official approval and merge stay with the maintainer.
