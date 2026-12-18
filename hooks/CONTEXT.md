# hooks/

Agent-client hooks shared by every contributor. They turn the "never do" rules of [`AGENTS.md`](../AGENTS.md#agent-limits) into a block, so a mistake stops before it runs.

| Hook | Blocks | Active in |
| --- | --- | --- |
| [`guard-commands.mjs`](guard-commands.mjs) | Pushing to `main`, force pushes, `--no-verify`, merging or approving a pull request (`gh` or API), AWS calls that are not read-only (`describe-`, `list-`, `get-` and a few other reads pass), and `terraform apply`, `destroy`, `import` or `state rm` outside CI | Claude Code, through [`.claude/settings.json`](../.claude/settings.json) |

- **How it blocks.** Claude Code runs it before every shell command. It exits with code 2 and the reason, and the agent sees the reason instead of the result.
- **Other clients.** Run `node hooks/guard-commands.mjs --check '<command>'`. Exit 2 means blocked.
- **Agents outside the clone.** An agent whose working directory is not this repository does not load `.claude/settings.json`. Its local settings must call the hook.
- **Limits.** It checks the literal command line, also inside `bash -c`, `eval` and `$(...)`. A wrapper that forwards `"$@"` to `aws` is not checked. It is a safety net, not a security boundary: CI, branch protection and IAM still decide.
- **The maintainer** runs a blocked command in a terminal, outside the agent.
- **Tests.** [`guard-commands.test.mjs`](guard-commands.test.mjs), run by `pnpm test:agent-hooks` in the `Lint` CI job. Add a case for every rule you change.

**Not here:**

- **Git hooks** live in [`lefthook.yml`](../lefthook.yml) and are described in [`docs/git-hooks.md`](../docs/git-hooks.md).
- **Maintainer-local hooks**, such as private client permissions, stay in ignored local files like `.claude/hooks-local/` ([maintainer-local-setup.md](../docs/maintainer-local-setup.md)).

A hook added here must work on a clean clone without private accounts. Review it like a security change: it runs on every contributor's machine.
