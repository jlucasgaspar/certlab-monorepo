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

Portable agent guidance lives in five root folders: `rules/`, `commands/`, `skills/`, `hooks/` and `agents/`. Each one has a `CONTEXT.md`. They hold only what an unaffiliated contributor can use: no private paths, accounts, tokens or client-specific permissions. To load a shared skill, point the client at `skills/<name>/SKILL.md` in your clone, from your ignored local instructions. A copy in a client's own skill folder also works: its links are relative to the clone, so open each `../../<path>` link as `<path>` from the root of your clone ([skills/CONTEXT.md](../skills/CONTEXT.md)).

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

The only AWS CLI profile for Certlab is `certlab-stage-read`. It signs in through IAM Identity Center as the Certlab user `admin` with the `certlab-stage-read` permission set on `certlab-stage`. Future accounts follow the same convention: `certlab-<account>-read`.

No permanent local profile exists for a `read-write` permission set, the management account or root. The only exception is a temporary `certlab-stage-read-write` profile for the state backend bootstrap or state recovery in `infra/README.md`: create it with `aws configure sso`, and when the procedure ends run `aws sso logout` first, then delete the profile and unset `AWS_PROFILE`. Never let an agent use it. See the exception in `docs/stage-bootstrap.md`. Workload changes run as Terraform in CI through GitHub OIDC. Billing, Organizations and Identity Center tasks run manually in the console with the appropriate identity. Root is used in the console only for tasks that AWS requires root to do. Never create access keys or IAM users for Certlab.

The profile uses one `sso-session` named `certlab`, in `us-east-1`, defined in the private `~/.aws/config`. Create it with `aws configure sso --no-browser`, open the printed URL in the dedicated Certlab browser profile, sign in as `admin` and choose the `certlab-stage-read` role. Use `aws sso login --profile certlab-stage-read --no-browser` to sign in and to renew an expired session, always opening the printed URL in the Certlab browser profile, and `aws sso logout` to sign out.

If the profile signs in as any identity other than `admin`, recreate it, keeping the name, from a clean session:

1. Run `aws sso logout`. It signs out every SSO profile on the machine, not only this one, and the cached token of the old user would otherwise be reused by the shared `certlab` session.
2. Delete the old `certlab-stage-read` profile from `~/.aws/config` and run `aws configure sso --no-browser` with the `certlab` session. Open the printed URL in the dedicated Certlab browser profile, so the authorization uses `admin`.
3. Run the checks below with that new session.

Check the setup in bash or zsh; from fish, run `bash` first and `exit` at the end. Each line prints only `pass` or `FAIL`; a failed call is `FAIL`, and stderr is dropped because AWS errors can quote identifiers:

```bash
profiles="$(aws configure list-profiles 2>/dev/null)" &&
  [ "$(grep '^certlab' <<<"$profiles")" = certlab-stage-read ] &&
  echo "only certlab-stage-read: pass" || echo "only certlab-stage-read: FAIL"
arn="$(aws sts get-caller-identity --profile certlab-stage-read --query Arn --output text 2>/dev/null)" &&
  [[ $arn == */AWSReservedSSO_certlab-stage-read_*/admin ]] &&
  echo "admin with certlab-stage-read: pass" || echo "admin with certlab-stage-read: FAIL"
aws s3 ls --profile certlab-stage-read >/dev/null 2>&1 && echo "read-only listing: pass" || echo "read-only listing: FAIL"
```

The maintainer also checks the account. Copy the 12-digit ID shown under `certlab-stage` in the AWS access portal in the Certlab browser profile and paste it at the silent prompt, so the expected value does not come from the profile under test. Never paste the ID in chat, issues or pull requests. Agents cannot open the portal and skip this check:

```bash
printf 'certlab-stage account ID: '; read -rs STAGE_ACCOUNT_ID; echo
account="$(aws sts get-caller-identity --profile certlab-stage-read --query Account --output text 2>/dev/null)" &&
  [ -n "$STAGE_ACCOUNT_ID" ] && [ "$account" = "$STAGE_ACCOUNT_ID" ] &&
  echo "account is certlab-stage: pass" || echo "account is certlab-stage: FAIL"
unset STAGE_ACCOUNT_ID account
```

If login fails, run `aws sso logout`, remove stale files from `~/.aws/sso/cache`, check that `AWS_ACCESS_KEY_ID` and `AWS_SESSION_TOKEN` are not set in the shell, and log in again. A `403` or `AccessDenied` on a change is expected: the profile is read-only.

Agents (Claude Code, Lumina and others) set `export AWS_PROFILE=certlab-stage-read` and also pass `--profile certlab-stage-read` to every AWS CLI call, because `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` in the shell override `AWS_PROFILE`. They use only read-only calls such as `describe-*`, `list-*` and `get-*`. Agents never mutate AWS, whatever credentials are available.

Private to the machine and never versioned: `~/.aws/config`, `~/.aws/credentials`, `~/.aws/sso/cache`, account IDs, the Identity Center start URL, e-mails and real ARNs. `~/.aws/credentials` must hold no Certlab credentials.

## Discord MCP

The Discord MCP used by maintainers is a community integration, not an official Discord product. Pin its version, restrict it to an explicit guild allow-list, expose only the required toolsets, and start in read-only mode. Grant the Discord bot access only to the channels it needs.

Store the bot token in the operating system credential store, never in `.mcp.json`, shell history, `.env` files, or repository content. Local MCP configuration may call an ignored helper from `.agent-local/` that retrieves the token at runtime. Keep server and channel identifiers in ignored local instructions when they are not intended to be public.
