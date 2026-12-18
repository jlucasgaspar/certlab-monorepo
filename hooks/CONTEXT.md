# hooks/

Portable agent-client hooks shared by every contributor. **There are none yet.**

- **Git hooks** are not here: they live in [`lefthook.yml`](../lefthook.yml) and are described in [`docs/git-hooks.md`](../docs/git-hooks.md).
- **Maintainer-local hooks** (private enforcement, client permissions) stay in ignored local files such as `.claude/hooks-local/` ([maintainer-local-setup.md](../docs/maintainer-local-setup.md)).

A hook added here must work on a clean clone without private accounts, and must be reviewed like a security change: it can block or run commands on every contributor's machine.
