import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { call, createAuthApp, defined, migrateTestDatabase } from './helpers/auth-harness';
import { captureLogs } from './helpers/log-capture';
import { createTestDatabase, runDatabaseTests, type TestDatabase } from './helpers/test-database';

// The maintainer command that issues a stage invite (src/modules/auth/commands/issue-invite.ts), run as the
// maintainer runs it, against a disposable PostgreSQL. See "Stage invites" in docs/api.md.

const apiRoot = join(import.meta.dirname, '..');

function issueInviteCommand(args: string[], env: Record<string, string>) {
  const inherited = { ...process.env };
  delete inherited.CERTLAB_INVITE_DATABASE_URL;
  return spawnSync(
    join(apiRoot, 'node_modules', '.bin', 'tsx'),
    ['src/modules/auth/commands/issue-invite.ts', ...args],
    { cwd: apiRoot, encoding: 'utf8', env: { ...inherited, ...env } },
  );
}

describe.skipIf(!runDatabaseTests)('auth:invite', () => {
  let database: TestDatabase;
  let url: string;

  beforeAll(async () => {
    database = await createTestDatabase();
    await migrateTestDatabase(database);
    const server = new URL(process.env.CERTLAB_TEST_DATABASE_URL ?? '');
    server.pathname = `/${database.name}`;
    url = server.toString();
  });

  afterAll(async () => {
    await database.drop();
  });

  it('issues an invite that admits one sign-up for its email', async () => {
    const result = issueInviteCommand([' Invited@Example.test '], {
      CERTLAB_INVITE_DATABASE_URL: url,
    });

    expect(result.status).toBe(0);
    const [intro, printedToken, expiry] = result.stdout.trim().split('\n');
    const token = defined(printedToken, 'the printed token');
    expect(intro).toMatch(/^Invite issued\./);
    expect(token).toMatch(/^[\w-]{43}$/);
    expect(expiry).toMatch(/^Expires at: \d{4}-\d{2}-\d{2}T/);
    expect(result.stdout).not.toContain('nvited@');
    expect(result.stderr).toBe('');

    const { rows } = await database.pool.query<{
      email: string;
      token_hash: string;
      days: string;
      consumed_at: Date | null;
    }>(
      `SELECT email, token_hash, consumed_at,
              round(extract(epoch FROM expires_at - created_at) / 86400) AS days
         FROM stage_invite`,
    );
    expect(rows).toEqual([
      {
        email: 'invited@example.test',
        token_hash: createHash('sha256').update(token).digest('hex'),
        days: '7',
        consumed_at: null,
      },
    ]);

    const { app } = createAuthApp(database, { logger: captureLogs().logger });
    const signUp = await call(app, 'POST', '/auth/sign-up/email', {
      body: { name: 'Invited', email: 'invited@example.test', password: 'invited-password-1' },
      invite: token,
    });
    expect(signUp.status).toBe(200);
  });

  it.each([
    [
      'without a database URL',
      ['someone@example.test'],
      {},
      'CERTLAB_INVITE_DATABASE_URL is not set.',
    ],
    ['with an invalid email', ['not-an-email'], { url: true }, 'The email is not a valid address.'],
    ['without an email', [], { url: true }, 'The email is not a valid address.'],
  ])('refuses to run %s', (_case, args, options, message) => {
    const result = issueInviteCommand(
      args,
      'url' in options ? { CERTLAB_INVITE_DATABASE_URL: url } : {},
    );

    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe(`Invite not issued: ${message}\n`);
  });

  it('prints neither the URL nor the text of the server when the connection fails', () => {
    const refused = 'postgres://maintainer:sentinel-password@127.0.0.1:1/certlab';
    const result = issueInviteCommand(['someone@example.test'], {
      CERTLAB_INVITE_DATABASE_URL: refused,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(
      /^Invite not issued: \w+\. Check the credential and the database\.\n$/,
    );
    expect(result.stderr).not.toContain('sentinel-password');
    expect(result.stderr).not.toContain('127.0.0.1');
  });
});
