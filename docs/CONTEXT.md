# docs/

Technical documentation of the current system: contracts, runbooks and contributor guides. History and archived evidence live in Linear ([README.md](../README.md#project-history-and-archived-records)).

| Need | Start at |
| --- | --- |
| Product, architecture, plan | [vision.md](vision.md), [design.md](design.md), [roadmap.md](roadmap.md), [adr/](adr/CONTEXT.md) |
| Stage deploy contract | [stage-api-deploy.md](stage-api-deploy.md); to confirm, diagnose or recover, run [`commands/stage-*.md`](../commands/CONTEXT.md) |
| AWS access and stage conventions | [stage-bootstrap.md](stage-bootstrap.md), [github-oidc-runbook.md](github-oidc-runbook.md), [aws-organization-runbook.md](aws-organization-runbook.md), [neon-stage-runbook.md](neon-stage-runbook.md) |
| Authentication contract | [auth-contract.md](auth-contract.md) |
| API: run locally, settings, errors, auth and database | [api.md](api.md); the auth tables are drawn in [auth-schema-diagram.md](auth-schema-diagram.md) |
| Terraform: layout, validation, private values, bootstrap and recovery | [infrastructure.md](infrastructure.md) |
| Checks | [ci.md](ci.md), [git-hooks.md](git-hooks.md). Review and issue rules are in [`rules/`](../rules/CONTEXT.md) |
| Repository security and local setup | [repository-security.md](repository-security.md), [maintainer-local-setup.md](maintainer-local-setup.md) |

Write or rewrite a page here with [`rules/markdown.md`](../rules/markdown.md).
