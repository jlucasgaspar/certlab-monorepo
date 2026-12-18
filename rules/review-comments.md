# Review comments

**The reviewer and the author write every GitHub review comment with the [`i-have-adhd`](../skills/i-have-adhd/SKILL.md) skill:** findings, round summaries and replies.

1. Write in Brazilian Portuguese, and open with the signature line ``made by `@reviewer-certlab` `` or ``made by `@dev-certlab` ``, with the handle in inline code so no account is mentioned.
2. Lead with the outcome: the verdict, the fix, or what is still open.
3. **Every blocker carries three things in the same comment:**
   - **Suggested fix:** a concrete change that resolves the problem.
   - **Where to apply it:** the file, line, function or test it touches.
   - **Validation:** the test, command or observable result that confirms it.

   The author may apply another fix that meets the same validation; the reviewer verifies against the validation.

4. A reply carries the SHA, what changed and how it was verified, or the reason it was not fixed.
5. One action per item. Keep problem, evidence, impact, fix, place and validation visible; collapse logs.
6. End with the next step and its owner when something remains.
7. Keep sensitive findings in an authorized private channel, out of the public record.

**Formatting.** GitHub removes inline CSS, so color comes from emoji and [alerts](https://docs.github.com/en/get-started/writing-on-github/getting-started-with-writing-and-formatting-on-github/basic-writing-and-formatting-syntax#alerts):

- Marks: 🔴 Crítica, 🟠 Alta, 🟡 Média, 🔵 Baixa, always with the text label.
- Group findings by severity in `<details>`, with label and count in `<summary>`; omit empty groups.
- Open a summary with `> [!CAUTION]` (Critical blocker), `> [!WARNING]` (High blocker) or `> [!TIP]` (local review complete). Alerts do not render inside `<details>`.

Templates: [`commands/review-pr.md`](../commands/review-pr.md#templates) (reviewer) and [`commands/fix-review.md`](../commands/fix-review.md#author-reply-template) (author).
