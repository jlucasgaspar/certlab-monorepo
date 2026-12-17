# Code review

Complete the review locally on the exact PR head. Require evidence for each acceptance criterion and each materially risky path touched by the change. Put confirmed blockers in GitHub review conversations on the relevant lines or files. Keep optional suggestions and the overall verdict in the review summary.

## Review locally

Start each review in a fresh session, including a re-review after a new push. Give the session the PR link, base and head SHAs, the current scope and acceptance criteria, and this guide. Keep earlier chats, findings, verdicts, and automated reviews out of the first pass. Record independent findings and questions before comparing them with earlier feedback and CI results.

1. Read the Linear issue and the current scope in the PR description. Inspect the merge-base diff in a clean local checkout at the recorded head SHA. Use the [architecture](design.md), [accepted decisions](adr/README.md), and [repository security rules](repository-security.md) as references.
2. Trace the changed behavior from its normal entry point to each affected caller, stored record, or external response. Check supported inputs, boundary cases, compatibility with existing data and clients, and failures at each step that can leave partial state.
3. Make a separate pass over the risk areas below. Inspect the relevant assertions and fixtures as well as the implementation. For each material path, identify what proves it works and which behavior would fail if the change were wrong.
4. Run the local checks that exercise those paths. Use disposable fixtures for database tests and local or mocked checks for infrastructure. Inspect the CI and automated review results for the same SHA. Report which checks ran, which passed, and which evidence is still missing.

### Risk areas

| Area | Verify when affected |
| --- | --- |
| API and shared contracts | Callers handling success and error responses, status codes, headers, validation at boundaries, and clients using the previous contract. |
| Auth, permissions, and privacy | Authorization at the entry point, isolation between users, the effective scope of database or IAM grants, and sensitive values in responses, errors, or logs. |
| Data and migrations | How existing records are handled, who can read and write, transaction boundaries, what persists after a partial failure, and what happens on retry or concurrent runs. |
| Deploys, infrastructure, and CI | The actual plan and apply sequence, destructive changes, least-privilege permissions, skipped or stale checks, and the documented recovery procedure. |
| Tests and runbooks | The path the test really executes, whether the assertions catch the regression, whether a skip can look like success, and whether the commands and expected results match the implementation. |

### Review verdict

- **Corrections required** when a confirmed finding requires a fix. Explain the scenario, the violated requirement or assumption, and the effect.
- **Evidence required** when a material risk or acceptance criterion remains unverified. State exactly what would establish it and who can supply that evidence. Keep a review thread open when the gap maps to a changed line or file.
- **Local review complete** when the acceptance criteria and material risks are accounted for, the relevant local checks passed, and blockers are closed for the reviewed SHA. Report CI, automated review, and post-deploy validation separately.

An automated verdict and green CI are supporting evidence. Inspect the paths the checks cover before recording a verdict. A confirmed defect with material impact requires a fix even when every current test passes. Keep speculative findings and style preferences out of blocking conversations.

## Finding severity

| Severity     | Treatment                                                           | Example                                                                  |
| ------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| 🔴 **Critical** (Crítica) | Blocks the merge.                                                   | Broken authorization exposes accounts, or a migration can destroy data.  |
| 🟠 **High** (Alta) | Blocks the merge.                                                   | A regression breaks an existing API contract or a required workflow.     |
| 🟡 **Medium** (Média) | Blocks when it affects acceptance criteria or creates material risk. | An omitted restart case can leave a migration only partly applied.       |
| 🔵 **Low** (Baixa) | Optional. Include it in the summary if it is worth mentioning.        | A clearer name would make an already correct condition easier to read.    |

Every finding that requires a fix is blocking. Explain the impact when a Medium finding blocks. Keep formatting and other mechanical checks in [CI](ci.md).

## Merge risk score

Each review round scores risk twice on the same scale: once for the whole PR and once for each finding. A higher score means a higher risk. The score never replaces the severity: severity decides whether a finding blocks, and the score explains how much damage the scenario can cause.

- **PR risk** covers the whole delivery at the reviewed SHA, including scenarios that come from the interaction between changes. Use the highest score among the identified scenarios and name the scenario that sets it.
- **Finding risk** scores the scenario the finding describes if it stays unfixed.

Estimate the likelihood that a failure scenario causes harm in the affected environment and its impact if it happens. Cross both levels in the matrix adapted from [NIST SP 800-30 Rev. 1, Appendix I, table I-2](https://nvlpubs.nist.gov/nistpubs/Legacy/SP/nistspecialpublication800-30r1.pdf#page=86).

| Likelihood ↓ / Impact → | Very low | Low | Moderate | High | Very high |
| ----------------------- | -------- | --- | -------- | ---- | --------- |
| **Very low**            | 1        | 1   | 1        | 2    | 2         |
| **Low**                 | 1        | 2   | 2        | 2    | 3         |
| **Moderate**            | 1        | 2   | 3        | 3    | 4         |
| **High**                | 1        | 2   | 3        | 4    | 5         |
| **Very high**           | 1        | 2   | 3        | 4    | 5         |

| Score | Label (pt-BR)               | Meaning                                                                       |
| ----- | --------------------------- | ----------------------------------------------------------------------------- |
| `0/5` | Sem risco identificado      | The evidence is sufficient and no risk scenario was found in the scope.       |
| `1/5` | Muito baixo                 | From the matrix.                                                              |
| `2/5` | Baixo                       | From the matrix.                                                              |
| `3/5` | Moderado                    | From the matrix.                                                              |
| `4/5` | Alto                        | From the matrix.                                                              |
| `5/5` | Muito alto                  | From the matrix.                                                              |
| `?/5` | Evidência insuficiente      | There is no basis to estimate likelihood or impact. Name the missing evidence. |

Mark a score as provisional when pending evidence could change it, and say what is missing. Update the scores on each new round.

## Open the pull request

Label every PR when it is opened. Pick at least one label for the kind of change (`feature`, `enhancement`, `bug`, `documentation`, `dependencies`) and one for each affected area (`frontend`, `backend`, `infra`, `ci`, `process`, `accessibility`). When no existing [label](https://github.com/jlucasgaspar/certlab-monorepo/labels) describes the change, create one with a short description and a color, and use it in the same PR. Update the labels when the scope changes.

## Post the review on GitHub

The author notifies the reviewer that the PR is ready, with the link, the head SHA, and the checks that ran. The reviewer publishes feedback in the PR and sends the maintainer the review link. The maintainer directs the author to make corrections. Keep the review and its follow-up in the GitHub conversations.

Each review round is one GitHub review: one summary plus one inline conversation per blocker. The rounds are numbered per PR (**Rodada 1**, **Rodada 2**, and so on) and count the first review and each re-review. The author answers inside the conversations of that review, so the discussion of a round stays in its block. After a new push, the next round opens a new review that follows the same template.

1. Verify the head SHA again before posting. In **Files changed**, start a review and add one comment for each blocker. Anchor it to the relevant line or changed file. Reuse an existing conversation if it already covers the same finding, and record its state in the new summary.
2. Submit the review as **Comment** when reviewing under the PR author's account. Unresolved review conversations block merges to `main` under the [branch protection rules](ci.md#branch-protection). A general comment or review summary provides a record but opens no conversation to resolve.
3. Write the summary with the [round template](#round-summary-template). Keep optional suggestions there. When there are no blockers, the summary is enough.

Every blocker comment states, in the same comment, how to fix the problem and how to prove it is resolved:

- **Suggested fix:** a concrete change that resolves the problem.
- **Where to apply it:** the file, line, function, or test that the change touches.
- **Validation:** the test, command, or observable result that confirms the resolution.

The author may apply a different fix when it meets the same validation. The reviewer verifies the fix against that validation, not against the suggested change.

CertLab agents write GitHub review comments in Brazilian Portuguese. Open every inline comment, review summary, and follow-up reply with the author signature on its own line, such as `made by @reviewer-certlab` or `made by @dev-certlab`. Format the handle as inline code to display the signature without mentioning an account. For sensitive findings, use an authorized private channel and keep the public record free of sensitive details.

### Formatting

GitHub removes inline CSS and most HTML attributes from comments, so color comes from emoji and Markdown alerts. [GitHub collapsed sections](https://docs.github.com/en/get-started/writing-on-github/working-with-advanced-formatting/organizing-information-with-collapsed-sections) and [GitHub alerts](https://docs.github.com/en/get-started/writing-on-github/getting-started-with-writing-and-formatting-on-github/basic-writing-and-formatting-syntax#alerts) describe the supported syntax.

- Use the same severity marks in the summary and in inline comments: 🔴 Crítica, 🟠 Alta, 🟡 Média, and 🔵 Baixa. Always keep the text label next to the emoji.
- Group findings by severity in `<details>` sections with the label and count in `<summary>`. Omit empty groups.
- Open the summary with a red `> [!CAUTION]` alert when a Critical finding blocks, an orange `> [!WARNING]` alert when a High finding blocks, and a green `> [!TIP]` alert when the local review is complete. Alerts do not render inside `<details>`, so keep them at the top level.
- Collapse long test output and supporting detail. Keep the problem, evidence, impact, suggested fix, where to apply it, and validation visible.

### Round summary template

```markdown
made by `@reviewer-certlab`

## 🔁 Rodada 1 · Correções necessárias

> [!WARNING]
> **🟠 1 bloqueio de severidade Alta.** O merge espera a correção.

| Item                | Estado                                                          |
| ------------------- | --------------------------------------------------------------- |
| **Commit revisado** | `abcdef1`                                                       |
| **Risco do PR**     | **3/5 · Moderado** |
| **Bloqueios**       | 1 aberto · 0 resolvidos                                         |
| **Pendências**      | Nenhuma                                                         |

**Por que 3/5:** clientes que dependem do `404` passam a tratar o erro como sucesso.

<details>
<summary>🟠 Alta · 1 bloqueio</summary>

| Achado | Risco do achado | Local | Conversa |
| --- | --- | --- | --- |
| Preserve o contrato de resposta | **3/5 · Moderado** | `apps/api/src/route.ts:42` | [abrir](https://github.com/OWNER/REPO/pull/1#discussion_r1) |

</details>

<details>
<summary>💡 Sugestões opcionais · 1</summary>

- Um nome mais claro deixaria a condição de `isExpired` mais fácil de ler.

</details>

<details>
<summary>🧪 Verificações</summary>

- Revisão local: teste da rota passou.
- CI: checks obrigatórios passaram.
- CodeRabbit: revisão pulada neste commit.

</details>
```

From Rodada 2 on, add a section for the findings of earlier rounds, linking each original conversation:

```markdown
<details>
<summary>↩️ Rodadas anteriores · 1 confirmado · 0 pendente</summary>

| Achado | Rodada | Estado |
| --- | --- | --- |
| Preserve o contrato de resposta | 1 | ✅ Corrigido em `1234abc` |

</details>
```

Use these verdict titles: **Correções necessárias**, **Evidência pendente**, and **Revisão local concluída**.

### Inline finding template

```markdown
made by `@reviewer-certlab`

### 🟠 Alta · Preserve o contrato de resposta para os clientes atuais

**Rodada 1** · Risco do achado **3/5 · Moderado** · Bloqueia o merge

**Problema:** a rota agora retorna `200` com um corpo de erro onde o contrato publicado prevê `404`.
**Evidência:** `apps/api/src/route.ts:42` e o teste da rota, que não confere o status.
**Impacto:** os clientes que usam o status para decidir vão interpretar o erro como sucesso.
**Correção sugerida:** retorne `404` quando o recurso não existir, em vez de `200` com um corpo de erro.
**Onde aplicar:** `apps/api/src/route.ts:42` e o teste da rota em `apps/api/test/route.test.ts`.
**Como validar:** o teste da rota pede um recurso ausente e confere que a resposta tem status HTTP `404`, conforme o contrato; `pnpm --filter @certlab/api test` passa. Outra correção vale se cumprir essa mesma validação.

<details>
<summary>Saída do teste</summary>

(log)

</details>
```

### Author reply template

After the push that addresses a finding, the author replies in the original conversation with the new SHA and the evidence of the checks, and leaves the conversation open. The reviewer resolves it after verifying the fix on the new SHA. When the author does not fix a finding, the reply gives the reason and the conversation stays open for the maintainer. When the maintainer accepts a documented exception, the conversation records the reason as an exception and the maintainer resolves it.

```markdown
made by `@dev-certlab`

**✅ Corrigido em `1234abc`**

- **O que mudou:** a rota volta a retornar `404` e o teste confere o status.
- **Como verifiquei:** `pnpm --filter @certlab/api test` passou.
- **Próximo passo:** conversa aberta para o Reviewer revalidar no novo SHA.
```

```markdown
made by `@dev-certlab`

**⏸️ Não corrigido · decisão do mantenedor**

- **Motivo:** a mudança está fora do escopo da LAB-NUMBER.
- **Próximo passo:** conversa aberta para o mantenedor decidir.
```

## Verify the fix

The author replies in the original conversation with the fix, its SHA, and the evidence of the checks, and leaves the conversation open. After the independent pass on the new head, check each reported fix against the earlier finding. Cover every relevant finding from earlier rounds, including conversations already marked as resolved, so a partial fix cannot drop out of the review. Rerun the relevant validation before resolving a conversation. The reviewer resolves it only after the fix is verified on the new SHA. When the maintainer accepts a documented exception, record the reason as an exception in the conversation and in the next round summary, and leave the conversation for the maintainer to resolve. When a blocker persists, keep the conversation open, reply there with the evidence, and list it in the next round summary. When a resolved conversation hides a blocker that persists, ask the maintainer to reopen it. Record the result in the next round summary against the latest SHA. Official approval and merge remain with the maintainer.

## Optional focused pass with Codex

Use the local review procedure above for the verdict. An extra Codex pass is useful when it can focus on a specific contract or failure path. From the verified checkout, set `base_sha` and `head_sha` to the recorded PR commits, then run a focused prompt:

```sh
codex exec --sandbox read-only "Review the Git diff from the merge base of ${base_sha} and ${head_sha} through ${head_sha}. Read the surrounding code and callers. Focus on the changed permission boundaries, compatibility with existing data, and the state left after failure or retry. Report only actionable findings with severity, file and line, triggering condition, and impact. Separately list material questions that the code alone cannot answer."
```

Adapt the focus to the PR. Use a checkout and inputs free of secrets and private workspace data. Verify any returned finding yourself, then run the relevant checks locally before publishing a verdict. [Codex CLI review guidance](https://developers.openai.com/cookbook/examples/codex/build_code_review_with_codex_sdk)
