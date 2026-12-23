# commands/

Versioned procedures that an agent or the maintainer runs on request, step by step, from a clean clone.

| Command | Use it when |
| --- | --- |
| [`prepare-ticket.md`](prepare-ticket.md) | Before creating any Linear issue: `grill-me` interview, decisions in Linear, issue draft |
| [`open-pr.md`](open-pr.md) | The author opens a pull request: checks, `simplify`, labels, handoff |
| [`review-pr.md`](review-pr.md) | The reviewer runs a round on the head SHA, with templates |
| [`fix-review.md`](fix-review.md) | The author fixes findings within scope and replies |
| [`stage-check.md`](stage-check.md) | Confirm a stage deploy or collect read-only evidence |
| [`stage-diagnose.md`](stage-diagnose.md) | Understand a failed stage run or migration |
| [`stage-migration-recovery.md`](stage-migration-recovery.md) | Fix a rejected migration timestamp or classify an uncertain migration |
| [`stage-recover-resource.md`](stage-recover-resource.md) | Roll back, delete and recreate, or forget a resource or alarm (maintainer) |
| [`stage-certificate.md`](stage-certificate.md) | Replace or check the stage certificate (maintainer) |
| [`stage-console-change.md`](stage-console-change.md) | Execution role, auth secret, tag or retention change in the console (maintainer) |
| [`stage-auth-email.md`](stage-auth-email.md) | Set up SES, the DKIM records and the test recipient, and run the controlled send (maintainer) |
| [`stage-oauth-apps.md`](stage-oauth-apps.md) | Register a stage OAuth app and store its credentials in SSM (maintainer) |
| [`stage-auth-rollout.md`](stage-auth-rollout.md) | Deploy order, exposure gate, maintainer steps and rollback of auth in stage |
| [`run-auth-collection.md`](run-auth-collection.md) | Run the auth and health flows in Postman, in Local or Stage, with the collection of `postman/` |
| [`stage-oidc.md`](stage-oidc.md) | Render, apply, verify or recreate the CI federation and its policies (administrator) |
| [`stage-read-profile-deny.md`](stage-read-profile-deny.md) | Prove the read profile cannot decrypt a `SecureString` (maintainer) |

Ask the agent to follow the file, for example "run `commands/prepare-ticket.md` for this request". Each command lists its dependencies and how to install them. The contracts these commands rely on stay in [`docs/`](../docs/CONTEXT.md).
