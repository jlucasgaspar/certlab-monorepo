import { errorCodes } from '@certlab/contracts/errors';
import { describe, expect, it } from 'vitest';

import { createApp } from '../src/app';

interface OpenApiDocument {
  openapi: string;
  paths: Record<
    string,
    Record<
      string,
      {
        responses: Record<
          string,
          { description: string; content?: Record<string, { schema: { $ref?: string } }> }
        >;
      }
    >
  >;
  components: { schemas: Record<string, unknown> };
}

const app = createApp({ docs: true });

async function loadDocument(): Promise<OpenApiDocument> {
  const response = await app.request('/openapi.json');
  expect(response.status).toBe(200);
  return (await response.json()) as OpenApiDocument;
}

describe('generated OpenAPI document', () => {
  it('documents GET /health with its 200 response', async () => {
    const document = await loadDocument();
    const operation = document.paths['/health']?.get;

    expect(document.openapi).toBe('3.1.0');
    expect(operation?.responses['200']?.content?.['application/json']?.schema.$ref).toBe(
      '#/components/schemas/HealthResponse',
    );
  });

  it('includes the shared error schema and describes the 404 as Hono not-found behaviour', async () => {
    const document = await loadDocument();
    const notFound = document.paths['/health']?.get?.responses['404'];

    expect(document.components.schemas).toHaveProperty('ErrorEnvelope');
    expect(notFound?.content?.['application/json']?.schema.$ref).toBe(
      '#/components/schemas/ErrorEnvelope',
    );
    expect(notFound?.description).toMatch(/Hono not-found/);
  });

  it('lists every shared error code in the ErrorCode schema', async () => {
    const document = await loadDocument();

    expect(document.components.schemas.ErrorCode).toMatchObject({ enum: [...errorCodes] });
  });

  it('serves a Swagger UI that loads the generated specification', async () => {
    const response = await app.request('/docs');
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('text/html');
    expect(html).toContain('/openapi.json');
  });
});
