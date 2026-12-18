# Fix review findings

**Run this as the author after a review round with findings.** Change only what each finding needs to pass the reviewer's validation. Uses the [`code-review-fix-scope`](../skills/code-review-fix-scope/SKILL.md) and [`coderabbit-review-follow-up`](../skills/coderabbit-review-follow-up/SKILL.md) skills.

1. Turn each finding into a checklist from its own text.
2. Change only what makes each item pass its validation. Leave out refactors, `simplify` and fixes nobody asked for; list them apart as "out of scope, not changed", with file and one sentence, for a later decision.
3. Close the round in one commit and run the checks of [`AGENTS.md`](../AGENTS.md#setup-and-commands).
4. Reply inside each original conversation with the [author reply template](#author-reply-template). Leave the reviewer's conversations open: the reviewer resolves them after verifying. Resolve CodeRabbit conversations yourself.
5. Send the reviewer the new full SHA and ask for the next round, within the [round limit](../rules/code-review.md#round-limit).

## Author reply template

When a finding is not fixed, give the reason and leave the conversation open for the maintainer.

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
