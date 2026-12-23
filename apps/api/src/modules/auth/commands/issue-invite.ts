// Issues one stage invite (LAB-54). The maintainer runs it outside the Lambda, with a database
// credential that may insert into stage_invite, never with the runtime credential:
//
//   CERTLAB_INVITE_DATABASE_URL=... pnpm --filter @certlab/api auth:invite <email>
//
// It prints the token once, for the maintainer to hand to the tester privately, and the expiry. It
// never prints the URL, the email or a text of the server or of the driver.
// See docs/api.md#stage-invites.

import {
  createDatabaseClient,
  databaseConnection,
} from '../../../infrastructure/db/runtime-database';
import { errorTypeOf } from '../../../infrastructure/http/thrown-values';
import { InvalidInviteEmailError, issueInvite } from '../services/invites';
import { SettingError } from '../settings';

async function main() {
  const email = process.argv[2];
  if (email === undefined || process.argv.length !== 3) {
    throw new InvalidInviteEmailError();
  }
  const url = process.env.CERTLAB_INVITE_DATABASE_URL;
  if (url === undefined || url === '')
    throw new SettingError('CERTLAB_INVITE_DATABASE_URL', 'missing');

  const client = createDatabaseClient(databaseConnection(url, 'CERTLAB_INVITE_DATABASE_URL'));
  client.on('error', () => undefined);
  await client.connect();
  try {
    const { token, expiresAt } = await issueInvite(client, email);
    process.stdout.write(
      [
        'Invite issued. Hand this token to the tester privately; it is shown only once:',
        token,
        `Expires at: ${expiresAt.toISOString()}`,
        '',
      ].join('\n'),
    );
  } finally {
    await client.end().catch(() => undefined);
  }
}

main().catch((error: unknown) => {
  const known = error instanceof SettingError || error instanceof InvalidInviteEmailError;
  process.stderr.write(
    known
      ? `Invite not issued: ${error.message}\n`
      : `Invite not issued: ${errorTypeOf(error)}. Check the credential and the database.\n`,
  );
  process.exitCode = 1;
});
