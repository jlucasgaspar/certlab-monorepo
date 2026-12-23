# Infrastructure

Terraform for Certlab. Everything in AWS is declared in `infra/`, except the governance resources described in [docs/aws-organization-runbook.md](aws-organization-runbook.md). The decisions behind this layout are in [ADR-0006](adr/0006-infrastructure-aws-terraform.md), [docs/design.md](design.md) section 6 and [docs/stage-bootstrap.md](stage-bootstrap.md).

Short file paths in this guide, such as `envs/stage/`, are relative to `infra/` ([map](../infra/CONTEXT.md)); paths that start with `infra/`, `scripts/` or `.github/` are relative to the repository root.

The repository is public. It contains no account IDs, bucket names, state or credentials. Private values live in local files that Git ignores (see [Private values](#private-values)).

## Layout

| Path | Purpose |
|---|---|
| `modules/state-backend/` | Private, versioned, encrypted S3 bucket for Terraform state, with native lock files. |
| `bootstrap/stage/` | Creates the stage state bucket. First applied with local state, then migrated into the bucket. |
| `modules/github-oidc/` | GitHub Actions OIDC provider and the CI role `stage-certlab-ci-deploy`, with least-privilege managed policies, one per theme. See [docs/github-oidc-runbook.md](github-oidc-runbook.md). |
| `envs/stage/` | The stage environment. It stores state in the bucket from `bootstrap/stage` and holds the GitHub OIDC federation and the API (`api.tf`): Lambda function, log group, HTTP API with `GET /health`, and the execution role adopted by `import`. `domain.tf` holds the ACM certificate and the custom domain `api.stage.certlab.app` with its API mapping (LAB-37). |

`envs/prod/` arrives in phase 3.

## Versions

- Terraform `1.17.2`, pinned in `.terraform-version`. The roots accept `~> 1.17`, and `scripts/validate-terraform.sh` fails when the installed version differs from the pinned one.
- AWS provider `~> 6.74`. Each root commits its `.terraform.lock.hcl` with hashes for `darwin_arm64` and `linux_amd64`. Update it with `terraform providers lock -platform=darwin_arm64 -platform=linux_amd64` in the root.
- State locking uses `use_lockfile = true`, so there is no DynamoDB table. This needs Terraform 1.10 or later.

## Validate (no AWS access)

```sh
scripts/validate-terraform.sh
```

It runs `terraform fmt -check`, then `init -backend=false -lockfile=readonly`, `validate` and, for roots that have a `tests/` directory, `terraform test` (mocked provider, no credentials) for every root. `envs/stage/tests/imports-known.tftest.hcl` fails if an imported resource would plan an in-place update, which CI could not apply. `envs/stage/tests/alarms.tftest.hcl` fails if an alarm is renamed outside the names that the CI role may write or gets an action. It never contacts AWS and CI runs the same script in the `Terraform` job.

## Private values

These files are ignored by Git. Copy each `*.example` file and replace the placeholders.

| File | Where | Content |
|---|---|---|
| `stage.local.tfvars` | `bootstrap/stage/` and `envs/stage/` | The `certlab-stage` account ID, plus the private bucket suffix (bootstrap) or the full state bucket name (stage). |
| `backend.local.hcl` | `bootstrap/stage/` and `envs/stage/` | The full bucket name: `stage-certlab-tfstate-` followed by the private suffix. |
| `backend.tf` | `bootstrap/stage/` | Copy of `backend.tf.example`, used only for the state migration. |

The provider refuses to run when the credentials belong to another account (`allowed_account_ids`). This blocks an apply in the management account by mistake.

CI does not read these files. The `Stage Terraform` workflow receives the same values from secrets of the GitHub Environment `stage` (see [docs/github-oidc-runbook.md](github-oidc-runbook.md#private-values-in-github)).

## Plan and apply the stage environment

`infra/envs/stage` is planned and applied only by the `Stage Terraform` workflow (`.github/workflows/stage-terraform.yml`), through the OIDC role. It runs on every push to `main` and by manual dispatch from `main`, plans with `-out`, checks the plan with the deletion guard, and applies that same plan: always on a push, and on a dispatch only when the `apply` input is checked. The workflow builds the Lambda zip before the plan; `terraform validate` does not need it (see [docs/stage-api-deploy.md](stage-api-deploy.md#artifact-change-detection-and-rollback)). Nobody applies `envs/stage` from a laptop. The OIDC provider and the CI role are created in the console, because CI cannot create the identity it runs as; changing or recreating them is in [docs/github-oidc-runbook.md](github-oidc-runbook.md#apply-a-policy-change-in-the-console-administrator).

## Bootstrap the stage state backend (maintainer, once)

This was a one-time exceptional procedure and already ran. The maintainer runs it, and agents never run `apply`. Use a temporary IAM Identity Center session for `certlab-stage` with `certlab-stage-read-write`, as the `admin` user (the 2026-11-27 run used the permission set then named `CertlabAdministrator`). Do not use the root user or access keys. No permanent local administrative profile exists: the normal flow is Terraform in CI through GitHub OIDC, and anything created by hand is imported into Terraform before it counts as managed.

1. Configure a temporary AWS CLI profile for `certlab-stage` and the `certlab-stage-read-write` role with `aws configure sso`, then `aws sso login --profile <profile>` and `export AWS_PROFILE=<profile>`. The profile name stays private. When the procedure ends, run `aws sso logout` first, then delete this profile and `unset AWS_PROFILE`, so only `certlab-stage-read` remains.
2. `cd infra/bootstrap/stage`, create `stage.local.tfvars` and `backend.local.hcl` from the examples.
3. `terraform init`, then `terraform plan -var-file=stage.local.tfvars -out=tfplan`. The plan must contain exactly these 6 resources and nothing else: the bucket, its public access block, ownership controls, versioning, encryption configuration and bucket policy.
4. `terraform apply tfplan`.
5. Migrate the bootstrap state into the new bucket:
   ```sh
   cp backend.tf.example backend.tf
   terraform init -migrate-state -backend-config=backend.local.hcl
   ```
   Answer `yes`. Then `terraform plan -var-file=stage.local.tfvars` must show no changes.
6. Confirm the state object exists in the bucket, and that the local copy is no longer the source of truth. Check all of these before deleting anything:
   - `backend.tf` exists in `bootstrap/stage/`, and `terraform init` reported the `s3` backend.
   - `aws s3 ls "s3://<bucket>/bootstrap/stage/"` lists `terraform.tfstate`.
   - `terraform plan -var-file=stage.local.tfvars` reads that state and reports no changes. A plan that wants to create the 6 resources again means the state is not in the bucket.

   Only then delete the local `terraform.tfstate*` files in `bootstrap/stage/`, and the `tfplan` file. If you delete them first, the recovery below restores the state.
7. Initialize the stage environment against the bucket:
   ```sh
   cd ../../envs/stage
   terraform init -backend-config=backend.local.hcl
   terraform apply -var-file=stage.local.tfvars
   ```
   There is nothing to create. The apply writes an empty state and takes and releases the lock, which proves the backend works.
8. Share only a sanitized result in the pull request or issue: which steps ran, the date and that the plan had no unexpected change. Never share the bucket name, account ID, state or plan files.

An agent can then verify the bucket read-only with the `certlab-stage-read` profile: versioning, encryption, public access block, ownership controls, the bucket policy and the tags.

In the bucket policy, `DenyInsecureTransport` denies every request without TLS, and `DenyPresignedStateDownloads` denies downloading the stage and bootstrap state objects through a presigned URL. Terraform and the AWS CLI sign the request header instead, so CI and the maintainer keep their access. The S3 console's **Open** action creates a presigned URL, so it returns `AccessDenied` on those objects; read a state version with the AWS CLI instead.

## Recovery

The recovery steps below write to the state bucket, so `certlab-stage-read` cannot run them. The maintainer runs them under the temporary administrator profile exception in [docs/stage-bootstrap.md](stage-bootstrap.md), with a temporary session as `admin` and `certlab-stage-read-write` on `certlab-stage`: create a temporary profile with `aws configure sso` (the name stays private), run `aws sso login --profile <profile>`, then `unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN` and `export AWS_PROFILE=<profile>` in that shell, and run the steps. Static credentials in the environment override `AWS_PROFILE`, and a leftover `AWS_PROFILE=certlab-stage-read` makes the write steps fail with `AccessDenied`. When they end, run `aws sso logout` first, then delete that profile and `unset AWS_PROFILE`, so only `certlab-stage-read` remains. Agents never run these steps. The bootstrap procedure above is not the recovery path: do not re-run it to recover state.

- **Lost bootstrap state before the migration (step 5).** Nothing else depends on it yet. Import the six resources into a fresh `bootstrap/stage` with `terraform import`, using the bucket name for all of them, then continue from step 5. If the bucket does not exist, apply again.
- **Lost or damaged remote state.** The bucket is versioned. List the versions of the state object with `aws s3api list-object-versions`, restore the last good one by copying it over the current key, then run `terraform plan` and check it shows no unexpected change.
- **Stuck lock.** A crashed run can leave `<key>.tflock` in the bucket. Make sure nobody is running Terraform, then `terraform force-unlock <lock-id>` with the ID from the error message.
- **Destroying the bucket.** `prevent_destroy` blocks it. Removing that protection and emptying the versions needs a recorded maintainer decision, because it deletes the state of every environment that uses the bucket.

## Cost

The state bucket holds a few kilobytes of state and versions. S3 storage and requests cost far less than USD 0.01 per month, and SSE-S3 encryption, versioning, public access block and bucket policy add no charge. There is no KMS key, no DynamoDB table and no replication.

## Verification record

| Date | Result |
|---|---|
| 2026-12-01 | GitHub OIDC federation (LAB-23). The administrator created the OIDC provider, the `stage-certlab-ci-deploy` role and its inline policy in the console. The maintainer configured the GitHub Environment `stage`. From `main`, the smoke test assumed the role, and `Stage Terraform` planned 3 imports with no change, applied them, and then planned no changes. A read-only inspection with `CertlabReadOnly` confirmed one GitHub provider with audience `sts.amazonaws.com`, the trust and inline policies equal to the code, no attached managed policy, a one-hour session, the four tags, and the three resources in the stage state with no lock left behind. The first smoke run, with the name-only subject, was denied with `AccessDenied`; the role now trusts the immutable subject. |
| 2026-11-27 | The maintainer ran the bootstrap as `certlab-owner` with `CertlabAdministrator`, then initialized and applied `envs/stage` against the remote backend. A read-only inspection with `CertlabReadOnly` on `certlab-stage` confirmed the bucket: Block Public Access on all four settings and not public, `BucketOwnerEnforced`, versioning enabled, `AES256` encryption, a `DenyInsecureTransport` policy, the four required tags, no DynamoDB table, and a native lock object created and removed with no lock left behind. The bootstrap state was lost before the migration, so the maintainer imported the six resources into a fresh state stored in the bucket, and the plan reported no changes. The read-only inspection then found the bootstrap and stage state objects in the bucket. |
