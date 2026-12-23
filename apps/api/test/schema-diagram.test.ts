import { readFile } from 'node:fs/promises';

import { sql } from 'drizzle-orm';
import { pgTable, text, unique, uniqueIndex } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import * as schema from '../src/modules/auth/persistence/schema';
import {
  renderSchemaDiagram,
  renderSchemaDiagramPage,
  schemaDiagramPath,
} from '../src/infrastructure/db/schema-diagram';
import * as driftedSchema from './fixtures/drifted-auth-schema';

// Foreign keys whose cardinality depends on the keys of the child table; the auth schema has none.
const parent = pgTable('parent', { id: text('id').primaryKey() });
const cardinalitySchema = {
  parent,
  // UNIQUE(parent_id, provider_id): many rows per parent, and neither column is unique alone.
  compositeUnique: pgTable(
    'composite_unique',
    {
      id: text('id').primaryKey(),
      parentId: text('parent_id')
        .notNull()
        .references(() => parent.id),
      providerId: text('provider_id').notNull(),
    },
    (table) => [unique().on(table.parentId, table.providerId)],
  ),
  // The foreign key is the primary key: at most one row per parent.
  primaryForeign: pgTable('primary_foreign', {
    parentId: text('parent_id')
      .primaryKey()
      .references(() => parent.id),
  }),
  // A unique index on the foreign key: at most one row per parent.
  uniqueIndexed: pgTable(
    'unique_indexed',
    { id: text('id').primaryKey(), parentId: text('parent_id').references(() => parent.id) },
    (table) => [uniqueIndex('unique_indexed_parent_id').on(table.parentId)],
  ),
  // A partial unique index does not make the column unique over the table.
  partialIndexed: pgTable(
    'partial_indexed',
    { id: text('id').primaryKey(), parentId: text('parent_id').references(() => parent.id) },
    (table) => [
      uniqueIndex('partial_indexed_parent_id')
        .on(table.parentId)
        .where(sql`${table.id} <> ''`),
    ],
  ),
};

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

  it('draws one-to-one only when the foreign key holds a whole primary or unique key', () => {
    const diagram = renderSchemaDiagram(cardinalitySchema);
    expect(diagram).toContain('  parent ||--o{ composite_unique : ');
    expect(diagram).toContain('  parent ||--o| primary_foreign : ');
    expect(diagram).toContain('  parent |o--o| unique_indexed : ');
    expect(diagram).toContain('  parent |o--o{ partial_indexed : ');
    expect(diagram).toContain('    text parent_id FK "not null"\n    text provider_id "not null"');
    expect(diagram).toContain('    text parent_id FK, UK\n');
  });

  it('picks up a table added to the schema on the next generation', () => {
    const diagram = renderSchemaDiagram(driftedSchema);
    expect(diagram).toContain('  drift_probe {\n    text id PK "not null"\n  }');
  });
});
