import { errorEnvelopeSchema } from '@certlab/contracts/errors';
import { healthResponseSchema } from '@certlab/contracts/health';
import { createRoute, OpenAPIHono } from '@hono/zod-openapi';

import { withValidationHooks } from '../../infrastructure/http/validation';

export const healthRoute = createRoute({
  method: 'get',
  path: '/health',
  tags: ['Health'],
  summary: 'Liveness check',
  description:
    'Reports that the API process is up. It checks no dependency (database, AWS) and sits outside the `/v1` business routes.',
  responses: {
    200: {
      description: 'The API is alive.',
      content: { 'application/json': { schema: healthResponseSchema } },
    },
    404: {
      description:
        'Not returned by this route. Documents the Hono not-found behaviour: any path that matches no route answers 404 with this envelope. `message` follows `Accept-Language` (`en` or `pt-BR`) and `Content-Language` states the language delivered.',
      content: { 'application/json': { schema: errorEnvelopeSchema } },
    },
  },
});

export function createHealthRoutes() {
  return withValidationHooks(new OpenAPIHono()).openapi(healthRoute, (c) =>
    c.json({ status: 'ok' as const }, 200),
  );
}
