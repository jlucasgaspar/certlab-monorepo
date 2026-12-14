# Maintainer Local Setup

This repository is public. Private services and machine-specific agent behavior must remain outside version control so a clean clone works without access to a maintainer's accounts.

## Public and local boundaries

Commit project-wide conventions, architecture, validation commands, and portable tooling. Keep private issue-tracker connections, OAuth state, personal filesystem paths, and client-specific permissions local.

The following files are intentionally ignored:

- `.mcp.json`: local MCP connections used by Claude Code.
- `.codex/config.toml`: local Codex MCP and maintainer instructions.
- `CLAUDE.local.md`: private project-specific instructions for Claude Code.
- `.claude/settings.local.json`: local Claude Code permissions and hooks.
- `.claude/hooks-local/`: local enforcement scripts.
- `.agent-local/`: local helper executables shared by agent clients.

OAuth credentials are stored by each client outside the repository. Never place access tokens or authorization headers in these files.

## Shared agent instructions

`AGENTS.md` is the canonical public instruction file. `CLAUDE.md` imports it so Codex, Claude Code, and other compatible agents receive the same project-wide guidance without relying on filesystem symlinks.

Use local instruction files only for details that do not apply to an unaffiliated contributor, such as private team identifiers or maintainer-specific permissions.

## Verification

Run the repository hygiene check before committing agent or maintainer configuration:

```sh
scripts/check-public-repo-hygiene.sh
```

Confirm ignored local files are not tracked:

```sh
git check-ignore .mcp.json .codex/config.toml CLAUDE.local.md .claude/settings.local.json
git ls-files .mcp.json .codex/config.toml CLAUDE.local.md .claude/settings.local.json
```

The first command should list the local files. The second command should print nothing.

On a new machine, recreate the ignored configuration locally and complete each client's OAuth flow. Do not copy credential stores into the repository.

## AWS CLI profile

The only AWS CLI profile for Certlab is `certlab-stage-read`. It signs in through IAM Identity Center as the Certlab user `admin` with the `certlab-stage-read` permission set on `certlab-stage`. Since LAB-47 no personal identity of the maintainer exists in Identity Center; open the AWS access portal in the dedicated Certlab browser profile. Future accounts follow the same convention: `certlab-<account>-read`.

No permanent local profile exists for a `read-write` permission set, the management account or root. The only exception is a temporary `certlab-stage-read-write` profile for the state backend bootstrap or state recovery in `infra/README.md`: create it with `aws configure sso`, and when the procedure ends run `aws sso logout` first, then delete the profile and unset `AWS_PROFILE`. Never let an agent use it. See the exception in `docs/stage-bootstrap.md`. Workload changes run as Terraform in CI through GitHub OIDC. Billing, Organizations and Identity Center tasks run manually in the console with the appropriate identity. Root is used in the console only for tasks that AWS requires root to do. Never create access keys or IAM users for Certlab.

The portal also lists `certlab-stage-read-write` for the same account. It is for console use only: never configure a permanent profile for it, and choose the `certlab-stage-read` role in `aws configure sso`.

The profile uses one `sso-session` named `certlab`, in `us-east-1`, defined in the private `~/.aws/config`. Create it with `aws configure sso`, sign in as `admin` and choose the `certlab-stage-read` role. A profile created before LAB-47 points to the tech lead user and the removed `CertlabReadOnly` role: delete it and create it again, keeping the name. Use `aws sso login --profile certlab-stage-read` to sign in, `aws sso logout` to sign out, and the same login command to renew an expired session.

Check the setup:

```sh
aws configure list-profiles | grep certlab        # prints only certlab-stage-read
aws sts get-caller-identity --profile certlab-stage-read --query Arn --output text   # role name contains certlab-stage-read, session name is admin
aws s3 ls --profile certlab-stage-read            # a read-only listing works
```

If login fails, run `aws sso logout`, remove stale files from `~/.aws/sso/cache`, check that `AWS_ACCESS_KEY_ID` and `AWS_SESSION_TOKEN` are not set in the shell, and log in again. A `403` or `AccessDenied` on a change is expected: the profile is read-only.

Agents (Claude Code, Lumina and others) set `export AWS_PROFILE=certlab-stage-read` and also pass `--profile certlab-stage-read` to every AWS CLI call, because `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` in the shell override `AWS_PROFILE`. They use only read-only calls such as `describe-*`, `list-*` and `get-*`. Agents never mutate AWS, whatever credentials are available.

Private to the machine and never versioned: `~/.aws/config`, `~/.aws/credentials`, `~/.aws/sso/cache`, account IDs, the Identity Center start URL, e-mails and real ARNs. `~/.aws/credentials` must hold no Certlab credentials.

## Discord MCP

The Discord MCP used by maintainers is a community integration, not an official Discord product. Pin its version, restrict it to an explicit guild allow-list, expose only the required toolsets, and start in read-only mode. Grant the Discord bot access only to the channels it needs.

Store the bot token in the operating system credential store, never in `.mcp.json`, shell history, `.env` files, or repository content. Local MCP configuration may call an ignored helper from `.agent-local/` that retrieves the token at runtime. Keep server and channel identifiers in ignored local instructions when they are not intended to be public.
