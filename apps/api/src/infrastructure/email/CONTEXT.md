# apps/api/src/infrastructure/email/

The transactional emails of auth: the transport (decision D7), Resend in the stage Lambda ([`resend.ts`](resend.ts)) and a memory transport locally and in tests, and the messages, built from the approved layout of the design system (`layout.ts`, `reset-password.ts`, [verify-email.ts](verify-email.ts)). A transport never logs, and a failure keeps only the provider error type. See [docs/auth-contract.md](../../../../../docs/auth-contract.md#email-transport-decision-d7) and [commands/stage-auth-email.md](../../../../../commands/stage-auth-email.md).
