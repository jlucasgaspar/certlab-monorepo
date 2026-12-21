# apps/api/src/email/

The transactional email transport of auth (decision D7): SES in the stage Lambda, a memory transport locally and in tests. A transport never logs, and a failure keeps only the SES error type. See [docs/auth-contract.md](../../../../docs/auth-contract.md#email-transport-decision-d7) and [commands/stage-auth-email.md](../../../../commands/stage-auth-email.md).
