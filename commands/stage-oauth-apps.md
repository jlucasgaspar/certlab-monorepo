# Register a stage OAuth app

Create the stage OAuth app of a provider and store its client ID and secret in SSM, so the stage API can sign people in with it ([OAuth providers](../docs/auth-contract.md#oauth-providers)).

**Who runs it:** the maintainer. Agents only prepare the pull request. **Result:** one app per provider, used only by stage, with the stage callback; two `SecureString` parameters per provider; no value in Git, tickets, chat, shell history or logs.

**Order:**

1. The pull request that adds the provider is reviewed.
2. The maintainer applies its `ReadOAuthCredentials` change to the execution role in the console ([Change the execution role](stage-console-change.md#change-the-execution-role)), then merges. Without the console step, the push run stops at the deletion guard.
3. The app and its parameters exist before the pull request that sets `AUTH_ENABLED` to `true`: with auth on, a missing parameter stops the cold start.

Placeholders: `<maintainer-email>`, `<tester-account>`, `<github-owner>`. Never write the real values in the repository or in a ticket.

## Google

In the [Google Cloud console](https://console.cloud.google.com/), in a project used only for stage:

1. **Google Auth Platform → Branding.** App name `Certlab Stage`, support email `<maintainer-email>`, authorized domain `certlab.app`.
2. **Audience.** User type External, publishing status **Testing**. Add each invited tester as a test user (`<tester-account>`); Google then refuses every other account.
3. **Data access.** Only `openid`, `.../auth/userinfo.email` and `.../auth/userinfo.profile`, the scopes the API requests. They need no Google verification.
4. **Clients → Create client.** Type Web application, name `certlab-stage-api`, no JavaScript origin, one authorized redirect URI, exactly `https://api.stage.certlab.app/auth/callback/google`.
5. Copy the client ID and the client secret straight into the parameters below.

## GitHub

In GitHub, signed in as `<github-owner>` (the maintainer account, or an organization it administers):

1. **Settings → Developer settings → OAuth Apps → New OAuth App.** Application name `Certlab Stage`, homepage URL `https://stage.certlab.app`, authorization callback URL exactly `https://api.stage.certlab.app/auth/callback/github`. Leave **Enable Device Flow** off.
2. **Generate a new client secret.** Copy the client ID and the secret straight into the parameters below; GitHub shows the secret once.
3. Nothing to set for permissions: the API requests only `user:email` when it starts a sign-in, which reads the person's addresses, private ones included, and nothing else. GitHub has no list of test users, so the [invite](../docs/auth-contract.md#admission-in-stage) is what limits sign-ups.

## Store the credentials

For each parameter of the provider, in **Systems Manager → Parameter Store → Create parameter**, `us-east-1`:

| Provider | Parameter | Value |
|---|---|---|
| Google | `/certlab/stage/auth/google-client-id` | The client ID |
| Google | `/certlab/stage/auth/google-client-secret` | The client secret |
| GitHub | `/certlab/stage/auth/github-client-id` | The client ID |
| GitHub | `/certlab/stage/auth/github-client-secret` | The client secret |

- Tier Standard, type `SecureString`, KMS key `alias/aws/ssm`.
- The [standard tags](../docs/stage-bootstrap.md#naming-and-tags) with `managed-by = manual`.
- Paste the value from the provider console. Never type it in a shell, a file or a ticket.

**Check, without values:** with the read profile, `aws ssm describe-parameters --parameter-filters Key=Name,Option=BeginsWith,Values=/certlab/stage/auth/ --profile certlab-stage-read --region us-east-1` lists the names and the type `SecureString`. The real sign-in is evidence of the stage smoke (LAB-64).

## Rotate or revoke

1. In the provider console, add a new client secret (Google: **Clients →** the client **→ Add secret**; GitHub: the OAuth app **→ Generate a new client secret**).
2. Store it in the same parameter, as a new version.
3. Raise `AUTH_SECRET_VERSION` in a pull request, as for the [auth secret](stage-console-change.md#create-the-auth-secret): the configuration change replaces every execution environment, and the new ones read the new value.
4. After that deploy, sign in once with the provider and a test account. Delete the old secret in the provider console only after that sign-in succeeds. Record the date only.
5. If the old secret was already deleted and the sign-in fails, store a valid secret and raise `AUTH_SECRET_VERSION` again.

To cut a provider off at once, delete or disable its client in the provider console: its callback then fails with `invalid_code` and no one signs in with it.
