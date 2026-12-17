import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';

import pg from 'pg';
import { describe, expect, it } from 'vitest';

import {
  checkJournalOrder,
  MigrationStepError,
  pendingMigrations,
  readRepositoryMigrations,
} from '../src/db/stage-migration';
import { connectMigrationClient, migrationConnection } from '../src/db/migration-url';
import { committedTags, migrateStage } from './helpers/migrate-stage';

// The journal guard and the checks that the command of the workflow runs before it connects, with no
// database. test/stage-migration.database.test.ts runs the step on PostgreSQL.

const apiRoot = join(import.meta.dirname, '..');

/** Runs the command of the workflow with this URL. */
const migrateStageWith = (url: string | undefined, env: Record<string, string> = {}) =>
  migrateStage({ ...(url === undefined ? {} : { CERTLAB_MIGRATION_DATABASE_URL: url }), ...env });

const migration = (tag: string, when: number, hash = tag) => ({ tag, when, hash });

describe('journal guard', () => {
  it('reads the committed journal with the hash of the migrator', async () => {
    const migrations = await readRepositoryMigrations(join(apiRoot, 'migrations'));
    expect(migrations.map((entry) => entry.tag)).toEqual(await committedTags());
    for (const entry of migrations) expect(entry.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(() => {
      checkJournalOrder(migrations);
    }).not.toThrow();
  });

  it('rejects a repeated or decreasing timestamp in the repository journal', () => {
    expect(() => {
      checkJournalOrder([migration('a', 1), migration('b', 1)]);
    }).toThrow(/two migrations with the timestamp 1: a and b/);
    expect(() => {
      checkJournalOrder([migration('a', 2), migration('b', 1)]);
    }).toThrow(/out of order: b \(1\) is older than a \(2\)/);
  });

  it('returns the pending migrations that are newer than every applied one', () => {
    const repository = [migration('a', 1), migration('b', 2), migration('c', 3)];
    expect(pendingMigrations(repository, [])).toEqual(repository);
    expect(pendingMigrations(repository, [{ when: 1, hash: 'a' }])).toEqual(repository.slice(1));
    expect(pendingMigrations(repository, repository)).toEqual([]);
  });

  it.each([
    ['older', [migration('a', 1), migration('b', 2)], [{ when: 3, hash: 'c' }]],
    ['equal', [migration('a', 1), migration('b', 2)], [{ when: 2, hash: 'other' }]],
  ])('rejects a pending migration %s than the newest applied one', (_, repository, applied) => {
    expect(() => pendingMigrations(repository, applied)).toThrow(MigrationStepError);
  });
});

describe('command of the workflow, before it connects', () => {
  const host = 'ep-example-123456.us-east-1.aws.neon.tech';

  it.each([
    ['no URL', undefined, 'CERTLAB_MIGRATION_DATABASE_URL is not set.'],
    ['an invalid URL', 'not a url', 'is not a valid URL'],
    ['another protocol', `mysql://user:secret@${host}/db?sslmode=require`, 'postgres:// URL'],
    ['no TLS', `postgres://user:secret@${host}/db`, 'must require TLS'],
    ['a weak TLS mode', `postgres://user:secret@${host}/db?sslmode=prefer`, 'must require TLS'],
    [
      'the pooled endpoint',
      `postgres://user:secret@ep-example-123456-pooler.us-east-1.aws.neon.tech/db?sslmode=require`,
      'must use the direct endpoint',
    ],
  ])('refuses %s and prints neither host nor password', (_, url, message) => {
    const result = migrateStageWith(url);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(result.stdout + result.stderr).not.toMatch(/ep-example|secret/);
  });

  it('masks the host, the endpoint ID and the password in GitHub Actions, escaped', () => {
    const result = migrateStageWith(
      'postgres://user:s%25cret@ep-example-123456.invalid/db?sslmode=require',
      { GITHUB_ACTIONS: 'true' },
    );
    expect(result.status).toBe(1);
    expect(result.stdout.split('\n').filter((line) => line.startsWith('::add-mask::'))).toEqual([
      '::add-mask::ep-example-123456.invalid',
      '::add-mask::ep-example-123456',
      // The password is s%cret; the runner reads %25 back as %.
      '::add-mask::s%25cret',
    ]);
  });

  it('reports a client error by its phase and code only', () => {
    const result = migrateStageWith('postgres://user:secret@db.invalid/db?sslmode=require');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(
      /^Migration step failed: connection failed with client error [A-Z0-9_]+\.\n$/,
    );
    expect(result.stderr).not.toMatch(/db\.invalid|secret/);
  });
});

describe('connection that the command opens', () => {
  const host = 'ep-example-123456.us-east-1.aws.neon.tech';

  it('gives the driver only the checked fields, with certificate checks', () => {
    expect(
      migrationConnection(
        `postgresql://certlab_migrator:p%40ss@${host}:5433/neondb?sslmode=require&channel_binding=require`,
      ),
    ).toEqual({
      config: {
        host,
        port: 5433,
        user: 'certlab_migrator',
        password: 'p@ss',
        database: 'neondb',
        ssl: { rejectUnauthorized: true },
        enableChannelBinding: true,
        application_name: 'certlab-stage-migration',
      },
      secrets: [host, 'ep-example-123456', 'p@ss'],
    });
  });

  it.each([
    ['a host in the query string', `postgres://u:p@${host}/db?sslmode=require&host=evil.invalid`],
    ['connection options', `postgres://u:p@${host}/db?sslmode=require&options=-c%20role%3Dx`],
    ['a repeated sslmode', `postgres://u:p@${host}/db?sslmode=require&sslmode=disable`],
    ['two hosts', `postgres://u:p@${host},evil.invalid/db?sslmode=require`],
    ['no database', `postgres://u:p@${host}/?sslmode=require`],
    ['no user', `postgres://${host}/db?sslmode=require`],
    [
      'another channel binding',
      `postgres://u:p@${host}/db?sslmode=require&channel_binding=disable`,
    ],
    [
      'the pooled endpoint in upper case',
      'postgres://u:p@EP-EXAMPLE-123456-POOLER.us-east-1.aws.neon.tech/db?sslmode=require',
    ],
    [
      'the pooled endpoint with a final dot',
      'postgres://u:p@ep-example-123456-pooler.us-east-1.aws.neon.tech./db?sslmode=require',
    ],
  ])('refuses %s before it connects', (_, url) => {
    expect(() => migrationConnection(url)).toThrow(MigrationStepError);
  });
});

describe('channel binding that the URL requires', () => {
  /** A backend message: its type, its length and its body. */
  const message = (type: string, body: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeInt32BE(body.length + 4);
    return Buffer.concat([Buffer.from(type), length, body]);
  };
  const int32 = (value: number) => {
    const buffer = Buffer.alloc(4);
    buffer.writeInt32BE(value);
    return buffer;
  };
  const authentication = {
    'plain SCRAM-SHA-256': message(
      'R',
      Buffer.concat([int32(10), Buffer.from('SCRAM-SHA-256\0\0')]),
    ),
    'a cleartext password': message('R', int32(3)),
    'an MD5 password': message('R', Buffer.concat([int32(5), Buffer.from('salt')])),
    'no authentication': Buffer.concat([message('R', int32(0)), message('Z', Buffer.from('I'))]),
  };

  it.each(Object.entries(authentication))(
    'refuses %s, and no password leaves the client',
    async (_, request) => {
      // A stand-in server without TLS that answers the startup message with this request and records
      // what the client sends after it.
      const received: Buffer[] = [];
      const sockets = new Set<Socket>();
      const server = createServer((socket) => {
        sockets.add(socket);
        let startup = true;
        socket.on('data', (data: Buffer) => {
          if (startup) {
            startup = false;
            socket.write(request);
          } else {
            received.push(data);
          }
        });
        socket.on('error', () => undefined);
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as { port: number };
      try {
        const { config } = migrationConnection(
          `postgres://certlab_migrator:secret@localhost:${String(port)}/db?channel_binding=require`,
        );
        const client = new pg.Client({ ...config, host: '127.0.0.1' });
        await expect(connectMigrationClient(client, true)).rejects.toThrow(
          'The server did not authenticate with channel binding (SCRAM-SHA-256-PLUS), which channel_binding=require of the migration URL requires.',
        );
        // No password message (type p): at most the terminate message (type X) of the close.
        expect(Buffer.concat(received).toString('latin1')).not.toMatch(/p|secret/);
      } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise((resolve) => server.close(resolve));
      }
    },
  );
});
