import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

import * as schema from '../src/auth/schema';
import {
  renderSchemaDiagram,
  renderSchemaDiagramPage,
  schemaDiagramPath,
} from '../src/db/schema-diagram';
import * as driftedSchema from './fixtures/drifted-auth-schema';

describe('auth schema diagram', () => {
  it('matches the committed page, so a schema change without `db:diagram` fails', async () => {
    expect(await readFile(schemaDiagramPath, 'utf8')).toBe(renderSchemaDiagramPage(schema));
  });

  it('shows the keys and the foreign key relationships of the auth tables', () => {
    const diagram = renderSchemaDiagram(schema);
    expect(diagram).toContain('    text id PK "not null"');
    expect(diagram).toContain('    text email UK "not null"');
    expect(diagram).toContain('    text user_id FK "not null"');
    expect(diagram).toContain('  user ||--o{ session : "user_id to id, on delete cascade"');
    expect(diagram).toContain('  user ||--o{ account : "user_id to id, on delete cascade"');
    for (const table of [
      'account',
      'rate_limit',
      'session',
      'stage_invite',
      'user',
      'verification',
    ]) {
      expect(diagram).toContain(`  ${table} {`);
    }
  });

  it('picks up a table added to the schema on the next generation', () => {
    const diagram = renderSchemaDiagram(driftedSchema);
    expect(diagram).toContain('  drift_probe {\n    text id PK "not null"\n  }');
  });
});
