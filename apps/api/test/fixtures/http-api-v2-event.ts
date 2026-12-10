import type { handler } from '../../src/lambda';

export type HttpApiEvent = Parameters<typeof handler>[0];

/** HTTP API payload format 2.0 event for a GET of `path`, with placeholder identifiers. */
export function httpApiEvent(
  path: string,
  headers: Record<string, string> = {},
  apiGatewayRequestId = 'request-id',
): HttpApiEvent {
  return {
    version: '2.0',
    routeKey: '$default',
    rawPath: path,
    rawQueryString: '',
    headers: { host: 'example.execute-api.us-east-1.amazonaws.com', ...headers },
    requestContext: {
      accountId: '123456789012',
      apiId: 'example',
      authentication: null,
      authorizer: {},
      domainName: 'example.execute-api.us-east-1.amazonaws.com',
      domainPrefix: 'example',
      http: {
        method: 'GET',
        path,
        protocol: 'HTTP/1.1',
        sourceIp: '192.0.2.1',
        userAgent: 'vitest',
      },
      requestId: apiGatewayRequestId,
      routeKey: '$default',
      stage: '$default',
      time: '03/Dec/2026:12:00:00 +0000',
      timeEpoch: 1796299200000,
    },
    body: null,
    isBase64Encoded: false,
  };
}
