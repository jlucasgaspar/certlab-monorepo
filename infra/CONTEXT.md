# infra/

Terraform for Certlab: the stage state bootstrap, the stage environment and the modules they use. Versions, validation, private values, bootstrap and recovery are in [docs/infrastructure.md](../docs/infrastructure.md); the stage deploy is in [docs/stage-api-deploy.md](../docs/stage-api-deploy.md).

| Folder | What it holds |
| --- | --- |
| `bootstrap/stage/` | The stage state bucket, applied once by the maintainer |
| `envs/stage/` | The stage environment; `tests/` the `terraform test` suites |
| `modules/state-backend/` | The private, versioned, encrypted state bucket |
| `modules/github-oidc/` | The GitHub Actions OIDC provider and the CI role |
