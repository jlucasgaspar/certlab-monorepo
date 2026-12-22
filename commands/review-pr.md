# Review a pull request

**Run this as the reviewer for each round, on the exact head SHA.** Rules: [`rules/code-review.md`](../rules/code-review.md) and [`rules/review-comments.md`](../rules/review-comments.md). Needs `gh` and a clean checkout.

## Review locally

Start each round, including a re-review, in a fresh session with the PR link, the base and head SHAs, the scope and the acceptance criteria. Record your findings before you compare them with earlier feedback, CI and automated reviews.

1. Read the Linear issue and the PR description. Inspect the merge-base diff in a clean checkout at the head SHA. References: [architecture](../docs/design.md), [ADRs](../docs/adr/CONTEXT.md), [repository security](../docs/repository-security.md).
2. Trace the changed behavior from its entry point to each affected caller, stored record or external response, including failures that leave partial state.
3. Check each risk area the change touches, and what proves it works:

   | Area | Verify when affected |
   | --- | --- |
   | API and shared contracts | Success and error responses, status codes, headers, validation, clients of the previous contract |
   | Auth, permissions and privacy | Authorization at the entry point, user isolation, the real scope of database or IAM grants, sensitive values in responses or logs |
   | Data and migrations | Existing records, readers and writers, transactions, partial failure, retry and concurrent runs |
   | Deploys, infrastructure and CI | The real plan and apply sequence, destructive changes, least privilege, skipped or stale checks, recovery |
   | Tests and runbooks | What the test really runs, whether it catches the regression, whether a skip looks like success, whether commands match the code |

4. Run the local checks that exercise those paths (disposable databases, local or mocked infrastructure). Inspect CI and the automated review for the same SHA. Say which checks ran and passed, and which evidence is missing.

## Verdict

- **Correções necessárias:** a confirmed blocker needs a fix.
- **Evidência pendente:** a material risk or criterion is unproven. Say what proves it and who can supply it.
- **Revisão local concluída:** criteria and material risks are covered, the relevant checks passed, and no blocker is open on the reviewed SHA. Report CI, automated review and post-deploy validation separately.

## Post the review

Each round is one GitHub review: one summary plus one inline conversation per blocker, numbered per PR (**Rodada 1**, **Rodada 2**…).

1. Verify the head SHA again. In **Files changed**, add one comment per blocker on its line or file. Reuse an existing conversation for the same finding.
2. Submit the review as **Comment**. Unresolved conversations block merges to `main` ([branch protection](../docs/ci.md#branch-protection)).
3. Write the summary with the [round template](#round-summary). Optional suggestions stay there.

## Verify the fix

On the next round, after an independent pass on the new head, check each reported fix against its finding and validation, including earlier rounds and resolved conversations, so a partial fix cannot drop out.

- **Fixed:** rerun the validation, then resolve the conversation.
- **Still blocked:** keep it open, reply with the evidence and list it in the summary. If a resolved conversation hides it, ask the maintainer to reopen it.
- **Exception accepted by the maintainer:** record the reason in the conversation and the summary, and leave it for the maintainer to resolve.

## Templates

### Round summary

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

From Rodada 2 on, add the earlier findings, linking each original conversation:

```markdown
<details>
<summary>↩️ Rodadas anteriores · 1 confirmado · 0 pendente</summary>

| Achado | Rodada | Estado |
| --- | --- | --- |
| Preserve o contrato de resposta | 1 | ✅ Corrigido em `1234abc` |

</details>
```

### Inline finding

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
