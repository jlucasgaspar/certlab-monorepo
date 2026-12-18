# Code review

Review each pull request locally on its exact head SHA, block only on what matters for the MVP, and keep every finding and reply in GitHub review conversations.

**Rules at a glance**

1. Block only when a finding has a concrete impact on the acceptance criteria, on a contract in force, or a material risk such as security, data or recovery ([What blocks a pull request](#what-blocks-a-pull-request)).
2. Every blocker says how to fix it, where, and how to prove it ([Post the review on GitHub](#post-the-review-on-github)).
3. The author changes only what the findings ask ([Fix rounds](#fix-rounds)).
4. At most three review rounds per pull request before the maintainer decides ([Fix rounds](#fix-rounds)).
5. Reviewer and author write every review comment with the `i-have-adhd` skill ([Write comments that are easy to act on](#write-comments-that-are-easy-to-act-on)).

## What blocks a pull request

A finding blocks only when it has one of these impacts:

- **Acceptance.** An acceptance criterion of the Linear issue is not met or not proven.
- **Contract in force.** An API, data, deploy or procedure contract changes or breaks without its document and callers.
- **Material risk.** A plausible scenario harms security, privacy, data or the ability to deploy, diagnose or recover.

Use the same test for documentation. Missing or outdated documentation blocks only when it breaks one of those three, for example a runbook step that no longer matches the script. Ask for an exception case in a document only when it has that kind of impact. Everything else, including style, wording, hypothetical scenarios and "nice to have" detail, is an optional suggestion in the review summary.

## Review locally

Start each review, including a re-review after a new push, in a fresh session. Give it the PR link, the base and head SHAs, the scope and acceptance criteria, and this guide. Record your own findings before you compare them with earlier feedback, CI and automated reviews.

1. Read the Linear issue and the PR description. Inspect the merge-base diff in a clean checkout at the head SHA. Use the [architecture](design.md), [accepted decisions](adr/README.md) and [repository security rules](repository-security.md) as references.
2. Trace the changed behavior from its entry point to each affected caller, stored record or external response, including failures that can leave partial state.
3. Check the risk areas below that the change touches, and what proves each material path works.
4. Run the local checks that exercise those paths (disposable databases, local or mocked infrastructure). Inspect CI and the automated review for the same SHA. Say which checks ran, passed, and which evidence is missing.

| Area | Verify when affected |
| --- | --- |
| API and shared contracts | Success and error responses, status codes, headers, validation, clients of the previous contract |
| Auth, permissions and privacy | Authorization at the entry point, user isolation, the real scope of database or IAM grants, sensitive values in responses or logs |
| Data and migrations | Existing records, who reads and writes, transactions, partial failure, retry and concurrent runs |
| Deploys, infrastructure and CI | The real plan and apply sequence, destructive changes, least privilege, skipped or stale checks, the recovery procedure |
| Tests and runbooks | What the test really executes, whether it catches the regression, whether a skip looks like success, whether commands and results match the code |

Green CI and an automated verdict are supporting evidence, not a verdict. A confirmed defect with material impact needs a fix even when every test passes.

### Review verdict

- **Correções necessárias** (corrections required): a confirmed blocker needs a fix.
- **Evidência pendente** (evidence required): a material risk or criterion is unproven. Say what proves it and who can supply it.
- **Revisão local concluída** (local review complete): criteria and material risks are covered, the relevant checks passed, and no blocker is open on the reviewed SHA. Report CI, automated review and post-deploy validation separately.

## Finding severity

| Severity | Treatment | Example |
| --- | --- | --- |
| 🔴 **Critical** (Crítica) | Blocks the merge | Broken authorization exposes accounts, or a migration can destroy data |
| 🟠 **High** (Alta) | Blocks the merge | A regression breaks an API contract or a required workflow |
| 🟡 **Medium** (Média) | Blocks only with an impact from [What blocks a pull request](#what-blocks-a-pull-request); say which | An omitted restart case can leave a migration partly applied |
| 🔵 **Low** (Baixa) | Optional suggestion in the summary | A clearer name for an already correct condition |

Keep formatting and other mechanical checks in [CI](ci.md).

## Merge risk score

Each round scores the whole PR and each finding on the same scale. Severity decides whether a finding blocks; the score says how much damage its scenario can cause.

- **PR risk:** the highest score among the scenarios at the reviewed SHA. Name the scenario that sets it.
- **Finding risk:** the scenario of the finding if it stays unfixed.

Cross the likelihood of harm with its impact, using the matrix adapted from [NIST SP 800-30 Rev. 1, table I-2](https://nvlpubs.nist.gov/nistpubs/Legacy/SP/nistspecialpublication800-30r1.pdf#page=86):

| Likelihood ↓ / Impact → | Very low | Low | Moderate | High | Very high |
| --- | --- | --- | --- | --- | --- |
| **Very low** | 1 | 1 | 1 | 2 | 2 |
| **Low** | 1 | 2 | 2 | 2 | 3 |
| **Moderate** | 1 | 2 | 3 | 3 | 4 |
| **High** | 1 | 2 | 3 | 4 | 5 |
| **Very high** | 1 | 2 | 3 | 4 | 5 |

Labels: `0/5` Sem risco identificado, `1/5` Muito baixo, `2/5` Baixo, `3/5` Moderado, `4/5` Alto, `5/5` Muito alto, and `?/5` Evidência insuficiente (name the missing evidence). Mark a score as provisional when pending evidence could change it.

## Open the pull request

The author prepares the PR in this order:

1. Run the checks of [AGENTS.md](../AGENTS.md#setup-and-commands) and fix what fails.
2. Run the Claude Code `simplify` skill on the diff of the issue, without changing behavior. If it changes anything, run the checks again and commit.
3. Open the PR ready for review (not draft), with the [template](../.github/pull_request_template.md), so CodeRabbit starts.
4. Label it: at least one label for the kind of change (`feature`, `enhancement`, `bug`, `documentation`, `dependencies`) and one for each affected area (`frontend`, `backend`, `infra`, `ci`, `process`, `accessibility`). When no existing [label](https://github.com/jlucasgaspar/certlab-monorepo/labels) fits, create one with a description and a color. Update the labels when the scope changes.
5. Right after opening it, send the reviewer the PR link, the full head SHA and the checks that ran. The reviewer follows its role guidance in [agents/reviewer.md](../agents/reviewer.md) and this guide.

## Post the review on GitHub

Each review round is one GitHub review: one summary plus one inline conversation per blocker. Rounds are numbered per PR (**Rodada 1**, **Rodada 2**…) and count the first review and each re-review. The author answers inside the conversations of that review.

1. Verify the head SHA again. In **Files changed**, add one comment per blocker, anchored to the line or file. Reuse an existing conversation for the same finding.
2. Submit the review as **Comment**. Unresolved conversations block merges to `main` ([branch protection](ci.md#branch-protection)).
3. Write the summary with the [round template](#round-summary-template). Optional suggestions stay there.

**Every blocker states, in the same comment, how to fix it and how to prove it:**

- **Suggested fix:** a concrete change that resolves the problem.
- **Where to apply it:** the file, line, function or test that the change touches.
- **Validation:** the test, command or observable result that confirms the resolution.

The author may apply a different fix when it meets the same validation. The reviewer verifies the fix against that validation, not against the suggested change.

### Write comments that are easy to act on

CertLab agents write review comments in Brazilian Portuguese. The reviewer and the author use the [`i-have-adhd`](../skills/i-have-adhd/SKILL.md) skill for every review comment: findings, summaries and replies.

- Open every comment with the signature line ``made by `@reviewer-certlab` `` or ``made by `@dev-certlab` ``, with the handle in inline code so no account is mentioned.
- Lead with the outcome or the decision: the verdict, the fix, or what is still open.
- One action per item. Keep the problem, evidence, impact, fix, place and validation visible; collapse logs.
- End with the next step and who takes it when something remains.
- Keep sensitive findings in an authorized private channel and the public record free of sensitive details.

### Formatting

GitHub removes inline CSS, so color comes from emoji and [alerts](https://docs.github.com/en/get-started/writing-on-github/getting-started-with-writing-and-formatting-on-github/basic-writing-and-formatting-syntax#alerts).

- Use the same marks everywhere: 🔴 Crítica, 🟠 Alta, 🟡 Média, 🔵 Baixa, always with the text label.
- Group findings by severity in `<details>` sections with the label and count in `<summary>`; omit empty groups.
- Open the summary with `> [!CAUTION]` for a Critical blocker, `> [!WARNING]` for a High blocker and `> [!TIP]` when the local review is complete. Alerts do not render inside `<details>`.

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

**Próximo passo:** o Dev corrige o bloqueio e responde na conversa com o novo SHA.
```

From Rodada 2 on, add the findings of earlier rounds, linking each original conversation:

```markdown
<details>
<summary>↩️ Rodadas anteriores · 1 confirmado · 0 pendente</summary>

| Achado | Rodada | Estado |
| --- | --- | --- |
| Preserve o contrato de resposta | 1 | ✅ Corrigido em `1234abc` |

</details>
```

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

After the push that addresses a finding, the author replies in the original conversation with the new SHA and the evidence, and leaves it open. The reviewer resolves it after verifying the fix. When the author does not fix a finding, the reply gives the reason and the conversation stays open for the maintainer.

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

## Fix rounds

The author fixes the findings with the [`code-review-fix-scope`](../skills/code-review-fix-scope/SKILL.md) skill:

1. Turn each finding into a checklist from its own text, and change only what makes each item pass the reviewer's validation.
2. Leave out refactors, `simplify`, and fixes the finding does not ask for. List them apart as "out of scope, not changed", with file and one sentence, for a later decision.
3. Close the round in one commit, run the checks, and reply in each conversation with the [template](#author-reply-template).

**Round limit.** Each PR has at most three review rounds; the first review and each re-review count, and a new commit, session or channel does not reset the count. When findings remain after the third round, the reviewer reports the result and the open items, and the PM takes them to the maintainer, who decides and approves how to continue before any other round starts.

## Verify the fix

After an independent pass on the new head, check each reported fix against its finding and validation, including findings of earlier rounds and conversations already resolved, so a partial fix cannot drop out.

- **Fixed:** rerun the validation, then resolve the conversation.
- **Still blocked:** keep it open, reply with the evidence and list it in the next summary. If a resolved conversation hides it, ask the maintainer to reopen it.
- **Exception accepted by the maintainer:** record the reason in the conversation and the next summary, and leave it for the maintainer to resolve.

Official approval and merge remain with the maintainer.
