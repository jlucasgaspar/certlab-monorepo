# apps/api/src/modules/auth/better-auth/

The integration with Better Auth 1.7.30. [`auth.ts`](auth.ts) builds the instance and wires each Certlab rule of `../rules/` into its hooks; [`rate-limit.ts`](rate-limit.ts), [`social-providers.ts`](social-providers.ts) and [`session-reader.ts`](session-reader.ts) build the options and the session read it uses.
