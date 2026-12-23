import { serve, type Http2Bindings, type HttpBindings, type ServerType } from '@hono/node-server';
import type { AddressInfo } from 'node:net';

import { createApp } from './app';
import { clientIpHeader, type AuthMount } from './modules/auth/http/routes';

export interface NodeServer {
  server: ServerType;
  port: number;
}

/**
 * The request with the client IP header set from the socket address, the local counterpart of the
 * Lambda `sourceIp`. An incoming header of that name is replaced (docs/auth-contract.md, "Key source").
 */
function withSocketIp(request: Request, env: HttpBindings | Http2Bindings): Request {
  // new Request() materializes TRACE as GET. No route accepts TRACE, so the original is kept.
  if (request.method === 'TRACE') return request;
  const headers = new Headers(request.headers);
  headers.delete(clientIpHeader);
  const address = env.incoming.socket.remoteAddress;
  if (address !== undefined) headers.set(clientIpHeader, address);
  return new Request(request, { headers });
}

/** Starts the app on Node with the local docs enabled. Port 0 picks a free port. */
export function startNodeServer(
  port: number,
  hostname = '127.0.0.1',
  auth?: AuthMount,
): Promise<NodeServer> {
  const app = createApp({ docs: true, auth });
  return new Promise((resolve, reject) => {
    const server = serve(
      {
        fetch: (request: Request, env: HttpBindings | Http2Bindings) =>
          app.fetch(withSocketIp(request, env), env),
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
