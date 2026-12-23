import { spawn } from 'node:child_process';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';

import pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ChannelBindingRequiredError,
  ChannelBoundClient,
  createRuntimeDatabase,
  databaseConnection,
} from '../src/infrastructure/db/runtime-database';

// channel_binding=require on the runtime pool and on the invite command (src/infrastructure/db/runtime-database.ts),
// with the rule of the migrator: a connection is used only after a completed SCRAM-SHA-256-PLUS
// exchange. No database is needed: a stand-in server and a stand-in exchange play the server.

const apiRoot = join(import.meta.dirname, '..');
const unbound =
  'The server did not authenticate with channel binding (SCRAM-SHA-256-PLUS), which channel_binding=require of the database URL requires.';

/** A backend message: its type, its length and its body. */
function message(type: string, body: Buffer) {
  const length = Buffer.alloc(4);
  length.writeInt32BE(body.length + 4);
  return Buffer.concat([Buffer.from(type), length, body]);
}

function int32(value: number) {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32BE(value);
  return buffer;
}

/** A server without TLS that offers plain SCRAM-SHA-256 only and records what the client sends. */
async function plainScramServer() {
  const received: Buffer[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    let startup = true;
    socket.on('data', (data: Buffer) => {
      if (startup) {
        startup = false;
        socket.write(message('R', Buffer.concat([int32(10), Buffer.from('SCRAM-SHA-256\0\0')])));
      } else {
        received.push(data);
      }
    });
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `postgres://certlab_app:sentinel-secret@127.0.0.1:${String(port)}/db?channel_binding=require`,
    /** What the client sent after the startup message, as text. */
    sent: () => Buffer.concat(received).toString('latin1'),
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

describe('channel_binding=require of a database URL', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refuses a pool connection without SCRAM-SHA-256-PLUS before any query', async () => {
    const server = await plainScramServer();
    const database = createRuntimeDatabase(databaseConnection(server.url, 'DATABASE_URL'));
    try {
      await expect(database.pool.query('SELECT 1')).rejects.toThrow(ChannelBindingRequiredError);
      // No password message (type p) and no query (type Q): at most the terminate message (type X).
      expect(server.sent()).not.toMatch(/p|Q|sentinel-secret/);
    } finally {
      await database.pool.end();
      await server.close();
    }
  });

  it('refuses it in the invite command, without a password or a text of the server', async () => {
    const server = await plainScramServer();
    try {
      const inherited = { ...process.env };
      delete inherited.CERTLAB_INVITE_DATABASE_URL;
      const child = spawn(
        join(apiRoot, 'node_modules', '.bin', 'tsx'),
        ['src/modules/auth/commands/issue-invite.ts', 'tester@example.test'],
        { cwd: apiRoot, env: { ...inherited, CERTLAB_INVITE_DATABASE_URL: server.url } },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (data: Buffer) => (stdout += data.toString()));
      child.stderr.on('data', (data: Buffer) => (stderr += data.toString()));
      const status = await new Promise<number | null>((resolve) => child.on('close', resolve));

      expect(status).toBe(1);
      expect(stdout).toBe('');
      expect(stderr).toBe(
        'Invite not issued: ChannelBindingRequiredError. Check the credential and the database.\n',
      );
      expect(server.sent()).not.toMatch(/p|Q|sentinel-secret/);
    } finally {
      await server.close();
    }
  });

  describe('a client after the exchange', () => {
    // The smallest DER that pg reads the signature algorithm from: sha256WithRSAEncryption.
    const certificate = Buffer.from('300f3000300b06092a864886f70d01010b', 'hex');

    interface Exchange {
      saslSession: { clientNonce: string; serverSignature?: string } | null;
      _handleAuthSASL(message: { mechanisms: string[] }): void;
      _handleAuthSASLContinue(message: { data: string }): Promise<void>;
      _handleAuthSASLFinal(message: { data: string }): void;
    }

    /** A channel-bound client whose transport is a stand-in and whose connect succeeds. */
    function standInClient() {
      vi.spyOn(pg.Client.prototype, 'connect').mockResolvedValue(undefined);
      const end = vi.spyOn(pg.Client.prototype, 'end').mockResolvedValue(undefined);
      const client = new ChannelBoundClient({
        user: 'certlab_app',
        password: 'sentinel-secret',
        enableChannelBinding: true,
      });
      const connection = (client as unknown as { connection: NodeJS.EventEmitter }).connection;
      Object.assign(connection, {
        stream: { getPeerCertificate: () => ({ raw: certificate }) },
        sendSASLInitialResponseMessage: () => undefined,
        sendSCRAMClientFinalMessage: () => undefined,
      });
      const handlers = client as unknown as Exchange;
      /** The server offers and completes SCRAM-SHA-256-PLUS with a valid signature. */
      const completeExchange = async () => {
        handlers._handleAuthSASL({ mechanisms: ['SCRAM-SHA-256-PLUS', 'SCRAM-SHA-256'] });
        const nonce = `${handlers.saslSession?.clientNonce ?? ''}server`;
        await handlers._handleAuthSASLContinue({
          data: `r=${nonce},s=${Buffer.from('salt').toString('base64')},i=4096`,
        });
        handlers._handleAuthSASLFinal({ data: `v=${handlers.saslSession?.serverSignature ?? ''}` });
      };
      return { client, completeExchange, end };
    }

    it('hands out a connection that completed SCRAM-SHA-256-PLUS, in both connect forms', async () => {
      const promised = standInClient();
      await promised.completeExchange();
      await expect(promised.client.connect()).resolves.toBe(promised.client);

      const called = standInClient();
      await called.completeExchange();
      const result = await new Promise<unknown[]>((resolve) => {
        called.client.connect((...args: unknown[]) => {
          resolve(args);
        });
      });
      expect(result).toEqual([null, called.client]);
    });

    it('closes a connection without the completed exchange, in both connect forms', async () => {
      const promised = standInClient();
      await expect(promised.client.connect()).rejects.toThrow(unbound);

      const called = standInClient();
      const [error] = await new Promise<unknown[]>((resolve) => {
        called.client.connect((...args: unknown[]) => {
          resolve(args);
        });
      });
      expect(error).toBeInstanceOf(ChannelBindingRequiredError);
      expect(called.end).toHaveBeenCalled();
    });
  });
});
