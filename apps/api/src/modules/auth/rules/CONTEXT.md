# apps/api/src/modules/auth/rules/

The rules of [docs/auth-contract.md](../../../../../../docs/auth-contract.md) that Better Auth does not enforce on its own: admission by invite, the session policy, email verification, password reset, account deletion and the rate-limit policy. Rules that change rows inside a Better Auth flow use the adapter of that flow, so they stay in its transaction.
