import { healthResponseSchema } from '@certlab/contracts/health';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { startNodeServer, type NodeServer } from '../src/node-server';
import { stubSession } from './helpers/auth-harness';

let running: NodeServer;

beforeAll(async () => {
  running = await startNodeServer(0);
});

afterAll(() => {
  running.server.close();
});

describe('Node server', () => {
  it('answers GET /health on localhost', async () => {
    const response = await fetch(`http://localhost:${String(running.port)}/health`);

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('application/json');
    expect(healthResponseSchema.parse(await response.json())).toEqual({ status: 'ok' });
  });

  it('serves the local Swagger UI', async () => {
    const response = await fetch(`http://localhost:${String(running.port)}/docs`);

    expect(response.status).toBe(200);
  });

  it('rejects the startup promise when the port is already in use', async () => {
    const occupier = createServer();
    await new Promise<void>((resolve) => occupier.listen(0, '127.0.0.1', resolve));
    const address = occupier.address();
    const busyPort = typeof address === 'object' && address !== null ? address.port : 0;

    try {
      await expect(startNodeServer(busyPort)).rejects.toMatchObject({ code: 'EADDRINUSE' });
    } finally {
      await new Promise((resolve) => occupier.close(resolve));
    }
  });

  it('sets the rate-limit IP header from the socket and drops a client value', async () => {
    const seen: (string | null)[] = [];
    const bodies: string[] = [];
    const handler = async (request: Request) => {
      seen.push(request.headers.get('x-certlab-client-ip'));
      bodies.push(await request.text());
      return new Response(null, { status: 204 });
    };
    const withAuth = await startNodeServer(0, '127.0.0.1', {
      trustedOrigins: ['https://web.certlab.test'],
      handler,
      ...stubSession(),
    });

    try {
      const response = await fetch(`http://127.0.0.1:${String(withAuth.port)}/auth/get-session`, {
        headers: { 'X-Certlab-Client-IP': '203.0.113.9' },
      });

      const posted = await fetch(`http://127.0.0.1:${String(withAuth.port)}/auth/sign-out`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"kept":true}',
      });

      expect([response.status, posted.status]).toEqual([204, 204]);
      expect(seen).toEqual(['127.0.0.1', '127.0.0.1']);
      expect(bodies).toEqual(['', '{"kept":true}']);
    } finally {
      withAuth.server.close();
    }
  });

  it('answers TRACE /auth/get-session with 404, as no route accepts it', async () => {
    const handler = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    const withAuth = await startNodeServer(0, '127.0.0.1', {
      trustedOrigins: ['https://web.certlab.test'],
      handler,
      ...stubSession(),
    });

    try {
      // fetch() refuses TRACE, so the request goes through node:http.
      const status = await new Promise<number | undefined>((resolve, reject) => {
        request({
          host: '127.0.0.1',
          port: withAuth.port,
          path: '/auth/get-session',
          method: 'TRACE',
        })
          .on('response', (response) => {
            response.resume();
            resolve(response.statusCode);
          })
          .on('error', reject)
          .end();
      });

      expect(status).toBe(404);
      expect(handler).not.toHaveBeenCalled();
    } finally {
      withAuth.server.close();
    }
  });
});
