import { serve, type ServerType } from '@hono/node-server';
import type { AddressInfo } from 'node:net';

import { createApp } from './app';
import type { AuthMount } from './auth/routes';

export interface NodeServer {
  server: ServerType;
  port: number;
}

/** Starts the app on Node with the local docs enabled. Port 0 picks a free port. */
export function startNodeServer(
  port: number,
  hostname = '127.0.0.1',
  auth?: AuthMount,
): Promise<NodeServer> {
  return new Promise((resolve, reject) => {
    const server = serve(
      {
        fetch: createApp({ docs: true, ...(auth === undefined ? {} : { auth }) }).fetch,
        port,
        hostname,
      },
      (info: AddressInfo) => {
        server.off('error', reject);
        resolve({ server, port: info.port });
      },
    );
    // Asynchronous listen errors (for example EADDRINUSE) reject the startup promise.
    server.once('error', reject);
  });
}
