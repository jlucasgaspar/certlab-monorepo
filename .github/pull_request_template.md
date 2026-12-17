## Summary

<!-- What changes and why, in a few bullets. -->

<!--
Linear link. Required. Keep exactly one line and replace the placeholder with the issue key.
Final PR (merging delivers every acceptance criterion and external step): `Fixes <KEY>`.
Partial PR (more work, manual steps or other PRs remain): `Contributes to <KEY>`.
Never use `Refs:` in the PR body. See docs/linear-pr-linking.md.
-->

Fixes LAB-NUMBER

## Testing

<!-- What you ran and what you verified. Mention anything you did not test. -->

- [ ] `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test` and `pnpm build` pass
- [ ] `pnpm lint:commits` passes (every commit follows Conventional Commits)

## Risk

<!-- What could break, who is affected, and how to roll back. -->

## Checklist

- [ ] The change is scoped to the Linear issue above; unrelated findings are reported separately
- [ ] Labels name the kind of change and each affected area (see docs/code-review.md#open-the-pull-request)
- [ ] No lint rule, test, type check or CI gate was weakened to make this pass
- [ ] No secrets, personal paths or private identifiers were added
- [ ] User-facing copy uses translation keys (`en` and `pt-BR`)
