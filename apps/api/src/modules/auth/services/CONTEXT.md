# apps/api/src/modules/auth/services/

Use cases that run outside a Better Auth endpoint. [`invites.ts`](invites.ts) issues a stage invite: it validates the email, creates the token and stores its hash through `../persistence/`.
