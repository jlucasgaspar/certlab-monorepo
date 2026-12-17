# AWS Organization runbook

This runbook verifies, recovers and protects the manually managed governance of the Certlab AWS Organization: the Organization, IAM Identity Center access, root protection and the cost budget (roadmap phase 1.2). The decisions it checks are in [stage-bootstrap.md](stage-bootstrap.md#manual-governance) and must not be changed here. A change to a decision is recorded there first. The record of the initial setup and of the later access migrations is archived in Linear (LAB-21, LAB-27 and LAB-47; see [where to find it](../README.md#project-history-and-archived-records)).

The repository is public. This page contains no account IDs, aliases, e-mail addresses, phone numbers, ARNs, QR codes or recovery data. Refer to private values by role (for example "the stage account e-mail alias") and keep them in the maintainer's password manager. See [Private identifiers](stage-bootstrap.md#private-identifiers).

## Responsibilities

- The **maintainer** runs every step that creates or changes an AWS resource or setting, in the console. Agents never do.
- **Agents** follow the maintainer through the steps and verify the result with read-only calls (see [Read-only verification](#read-only-verification)).
- Nothing here is managed by the application Terraform. Organizations, Identity Center, accounts, assignments, root settings and the budget stay manual.

## Private values

The maintainer keeps these values in the password manager, never in the repository, an issue or a pull request:

| Role | Needed for |
|---|---|
| Management account root e-mail and password | [Recovery](#recovery) and [exceptional root use](#exceptional-root-use) |
| Management account root MFA devices and recovery data | Recovery |
| `certlab-stage` account e-mail alias | Member account root recovery |
| AWS access portal URL | Every sign-in as `admin` |
| Identity Center e-mail for `admin` | Sign-in and MFA reset |
| Budget alert recipient e-mails | Budget alerts |

## Read-only verification

Only read-only calls run here. The Organization and Identity Center can be read only from the management account, and no local profile exists for it. The maintainer runs this block in AWS CloudShell, opened in the console as `admin` with `certlab-admin-read-write`, and shares a pass or fail line for each check. An agent never runs it. Do not commit or paste account IDs or raw output.

```sh
# CloudShell already carries the console session credentials, so no profile is needed.
# Unset static credentials so they cannot override it.
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
# Identity Center lives in us-east-1. CLI v1 ignores AWS_REGION, so set both.
export AWS_REGION=us-east-1 AWS_DEFAULT_REGION=us-east-1

# Organization exists, all features enabled (do not paste the raw output: it contains IDs and e-mail).
aws organizations describe-organization --query 'Organization.FeatureSet'

# One OU named Workloads under the root.
ROOT_ID="$(aws organizations list-roots --query 'Roots[0].Id' --output text)"
aws organizations list-organizational-units-for-parent --parent-id "$ROOT_ID" \
  --query 'OrganizationalUnits[].Name'

# Accounts: names and state only.
aws organizations list-accounts --query 'Accounts[].[Name,State]' --output text

# certlab-stage sits inside Workloads, and only the management account sits in the root.
OU_ID="$(aws organizations list-organizational-units-for-parent --parent-id "$ROOT_ID" \
  --query 'OrganizationalUnits[?Name==`Workloads`].Id' --output text)"
aws organizations list-accounts-for-parent --parent-id "$OU_ID" --query 'Accounts[].Name' --output text
aws organizations list-accounts-for-parent --parent-id "$ROOT_ID" --query 'Accounts[].Name' --output text

# Pass or FAIL checks below: exit statuses are checked, stderr is dropped (errors can quote IDs),
# JSON applies the query across all pages, and nothing prints names, e-mails or IDs.

# Identity Center: exactly one instance. On FAIL, INSTANCE and STORE stay empty, so dependent checks FAIL or skip.
INSTANCE= STORE=
count="$(aws sso-admin list-instances --query 'length(Instances)' --output json 2>/dev/null)" &&
  [ "$count" = 1 ] &&
  instance="$(aws sso-admin list-instances --query 'Instances[0].InstanceArn' --output text 2>/dev/null)" &&
  store="$(aws sso-admin list-instances --query 'Instances[0].IdentityStoreId' --output text 2>/dev/null)" &&
  [ -n "$instance" ] && [ -n "$store" ] && INSTANCE="$instance" STORE="$store" &&
  echo "identity center instance: pass" || echo "identity center instance: FAIL"

# Directory: one user named admin; one group, Admins, with 1 member.
[ -n "$STORE" ] &&
  users="$(aws identitystore list-users --identity-store-id "$STORE" \
    --query 'join(`,`, Users[].UserName)' --output json 2>/dev/null)" &&
  [ "$users" = '"admin"' ] && echo "directory users: pass" || echo "directory users: FAIL"
[ -n "$STORE" ] &&
  groups="$(aws identitystore list-groups --identity-store-id "$STORE" \
    --query 'join(`,`, Groups[].DisplayName)' --output json 2>/dev/null)" &&
  [ "$groups" = '"Admins"' ] &&
  admins_id="$(aws identitystore list-groups --identity-store-id "$STORE" \
    --query 'Groups[0].GroupId' --output text 2>/dev/null)" &&
  members="$(aws identitystore list-group-memberships --identity-store-id "$STORE" --group-id "$admins_id" \
    --query 'length(GroupMemberships)' --output json 2>/dev/null)" &&
  [ "$members" = 1 ] && echo "directory groups: pass" || echo "directory groups: FAIL"

# Permission sets: name, session duration and every attached policy type.
for arn in $([ -n "$INSTANCE" ] && aws sso-admin list-permission-sets --instance-arn "$INSTANCE" \
    --query 'PermissionSets[]' --output text); do
  aws sso-admin describe-permission-set --instance-arn "$INSTANCE" --permission-set-arn "$arn" \
    --query 'PermissionSet.[Name,SessionDuration]' --output text
  aws sso-admin list-managed-policies-in-permission-set --instance-arn "$INSTANCE" --permission-set-arn "$arn" \
    --query 'AttachedManagedPolicies[].Name' --output text
  aws sso-admin list-customer-managed-policy-references-in-permission-set --instance-arn "$INSTANCE" \
    --permission-set-arn "$arn" --query 'length(CustomerManagedPolicyReferences)' --output text
  aws sso-admin get-inline-policy-for-permission-set --instance-arn "$INSTANCE" --permission-set-arn "$arn" \
    --query 'length(InlinePolicy)' --output text
done

# The inline deny of certlab-stage-read is the document of docs/stage-bootstrap.md, compared by
# meaning, so a changed Effect or condition fails. Run it from the repository root.
tmp="$(mktemp -d)"
awk '/^### No secret values for the read profile/{f=1} f && /```json/{g=1; next} g && /```/{exit} g' \
  docs/stage-bootstrap.md >"$tmp/expected.json"
for arn in $([ -n "$INSTANCE" ] && aws sso-admin list-permission-sets --instance-arn "$INSTANCE" \
    --query 'PermissionSets[]' --output text); do
  [ "$(aws sso-admin describe-permission-set --instance-arn "$INSTANCE" --permission-set-arn "$arn" \
    --query 'PermissionSet.Name' --output text)" = certlab-stage-read ] &&
    aws sso-admin get-inline-policy-for-permission-set --instance-arn "$INSTANCE" --permission-set-arn "$arn" \
      --query InlinePolicy --output text >"$tmp/actual.json"
done
scripts/compare-iam-policy.sh "$tmp/expected.json" "$tmp/actual.json" >/dev/null 2>&1 &&
  echo "read profile deny: pass" || echo "read profile deny: FAIL"
rm -r "$tmp"

# Assignments: account, permission set and group name. Never print principal IDs.
for acc in $([ -n "$INSTANCE" ] && aws organizations list-accounts --query 'Accounts[].Id' --output text); do
  acc_name="$(aws organizations describe-account --account-id "$acc" --query 'Account.Name' --output text)"
  for arn in $(aws sso-admin list-permission-sets-provisioned-to-account --instance-arn "$INSTANCE" \
      --account-id "$acc" --query 'PermissionSets[]' --output text); do
    ps_name="$(aws sso-admin describe-permission-set --instance-arn "$INSTANCE" --permission-set-arn "$arn" \
      --query 'PermissionSet.Name' --output text)"
    for group_id in $(aws sso-admin list-account-assignments --instance-arn "$INSTANCE" --account-id "$acc" \
        --permission-set-arn "$arn" --query 'AccountAssignments[?PrincipalType==`GROUP`].PrincipalId' --output text); do
      echo "$acc_name | $ps_name | $(aws identitystore describe-group --identity-store-id "$STORE" \
        --group-id "$group_id" --query DisplayName --output text)"
    done
    aws sso-admin list-account-assignments --instance-arn "$INSTANCE" --account-id "$acc" --permission-set-arn "$arn" \
      --query 'length(AccountAssignments[?PrincipalType==`USER`])' --output text
  done
done

# Root posture of the management account: MFA on, zero access keys.
aws iam get-account-summary --query 'SummaryMap.[AccountMFAEnabled,AccountAccessKeysPresent]' --output text

# Centralized root access is enabled (the query omits the Organization ID).
aws iam list-organizations-features --query 'EnabledFeatures' --output text

# Budget: type, period, limit and number of cost filters (do not print subscribers).
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
aws budgets describe-budgets --account-id "$ACCOUNT" \
  --query 'Budgets[].[BudgetName,BudgetType,TimeUnit,BudgetLimit.Amount,BudgetLimit.Unit]' --output text

# Budget alerts: type, comparison, threshold and threshold type.
aws budgets describe-notifications-for-budget --account-id "$ACCOUNT" --budget-name certlab-stage-monthly \
  --query 'Notifications[].[NotificationType,ComparisonOperator,Threshold,ThresholdType]' --output text
```

Expected result:

| Check | Expected |
|---|---|
| Organization feature set | `ALL` |
| OUs under root | `Workloads` only |
| Accounts | `certlab-admin` (management) and `certlab-stage`, both `ACTIVE`, nothing else |
| Account parents | `certlab-stage` in `Workloads`; only `certlab-admin` directly in the root |
| Identity Center instance | `identity center instance: pass`. On `FAIL`, stop: the directory, permission set and assignment checks depend on it |
| Directory | `directory users: pass` (one user, named `admin`) and `directory groups: pass` (one group, `Admins`, with 1 member). Any `FAIL`, including a failed call, blocks closing the issue |
| Permission sets | Exactly `certlab-admin-read-write` (`PT1H`, `AdministratorAccess`), `certlab-stage-read-write` (`PT1H`, `AdministratorAccess`) and `certlab-stage-read` (`PT8H`, `ReadOnlyAccess`), each with 0 customer-managed policies. The two `read-write` sets have 0 inline policy characters; `certlab-stage-read` has only the inline deny of [No secret values for the read profile](stage-bootstrap.md#no-secret-values-for-the-read-profile): its length is not 0, and `read profile deny: pass`. A length alone is not enough, and `FAIL` blocks closing the issue. No `CertlabAdministrator`, `CertlabReadOnly` or `CertlabTechLead` |
| Assignments | Group `Admins` only: `certlab-admin-read-write` on `certlab-admin`, and `certlab-stage-read-write` and `certlab-stage-read` on `certlab-stage`. No other group. No direct user assignment (the user count is 0 on every line) |
| Root MFA / access keys | MFA enabled (`1`), 0 keys |
| Organizations features | `RootCredentialsManagement` and `RootSessions` |
| Budget | `certlab-stage-monthly`, `COST`, `MONTHLY`, 10 USD |
| Budget alerts | `ACTUAL` `GREATER_THAN` 50, 80 and 100; `FORECASTED` `GREATER_THAN` 100. The threshold type is `PERCENTAGE` or empty, which is the API default |

The calls cannot prove everything. The maintainer confirms by console or by a received alert: the active state of the budget recipient, the tested root MFA sign-in, the absence of persistent root credentials in `certlab-stage` and the sign-in with each permission set. Any divergence blocks closing the issue.

## Recovery

- **Lost Identity Center MFA:** sign in as the management account root user, then reset the MFA device of the Identity Center user. Register a new device immediately.
- **Lost root MFA:** use the second registered device. If both are lost, use the AWS account recovery process with the root e-mail and the phone number on the account, then register two new devices.
- **Lost access to the root e-mail:** this blocks recovery. Keep the e-mail on an account the maintainer controls with its own MFA, and review it at each periodic review.
- **Compromise suspected:** rotate the root password, delete any access key, review CloudTrail event history for the management account, and remove unknown Identity Center assignments.

Recovery data (backup codes, device serials, recovery e-mail, phone number) stays in the password manager only.

## Exceptional root use

Use the root user of the management account only for tasks that require it, such as changing the account's support plan or closing the account, and for recovery. Member accounts do not have a persistent root user; use centralized privileged root actions instead. Record each use in the pull request or issue by date and reason, never by credential.

When a member account task needs root credentials and no centralized privileged action covers it, run the privileged task that allows root password recovery from `certlab-admin` as `admin`. Then reset the member root password through the account's root e-mail inbox, do the task, and delete the root credentials again with centralized root access. Record the use as above.

## Periodic review

The review of this governance runs quarterly and after any access change, as a recurring checklist in the issue tracker. It uses the [read-only verification](#read-only-verification) above and the console confirmations listed after it, and records only the date and the outcome.
