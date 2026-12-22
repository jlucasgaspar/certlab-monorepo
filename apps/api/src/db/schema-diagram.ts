import { join } from 'node:path';

import { getTableName, is } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';

// Renders the tables of a Drizzle schema module as a Mermaid entity-relationship
// diagram: every table with its columns, primary (PK), unique (UK) and foreign
// (FK) keys, and one relationship per foreign key. It reads only the schema
// objects, so it needs no database. Tables, columns and relationships are
// sorted, so the same schema always gives the same text.

/** The committed page, written by `db:diagram` and compared by test/schema-diagram.test.ts. */
export const schemaDiagramPath = join(
  import.meta.dirname,
  '..',
  '..',
  '..',
  '..',
  'docs',
  'auth-schema-diagram.md',
);

export function renderSchemaDiagram(schema: Record<string, unknown>): string {
  const tables = Object.values(schema)
    .filter((value): value is PgTable => is(value, PgTable))
    .map((table) => getTableConfig(table))
    // Code-unit order, as `relationships.sort()`, so the text does not depend on the locale.
    .sort((a, b) => (a.name < b.name ? -1 : 1));

  const entities: string[] = [];
  const relationships: string[] = [];

  for (const table of tables) {
    const primary = new Set(table.primaryKeys.flatMap((key) => key.columns.map((c) => c.name)));
    const unique = new Set([
      ...table.columns.filter((c) => c.isUnique).map((c) => c.name),
      ...table.uniqueConstraints.flatMap((key) => key.columns.map((c) => c.name)),
    ]);
    const foreign = new Set<string>();

    for (const foreignKey of table.foreignKeys) {
      const reference = foreignKey.reference();
      const columns = reference.columns.map((c) => c.name);
      columns.forEach((name) => foreign.add(name));
      // `||` when every referencing column is required, `|o` when one may be empty.
      const parent = reference.columns.every((c) => c.notNull) ? '||' : '|o';
      const child = columns.every((name) => unique.has(name)) ? 'o|' : 'o{';
      const label = `${columns.join(', ')} to ${reference.foreignColumns.map((c) => c.name).join(', ')}, on delete ${foreignKey.onDelete ?? 'no action'}`;
      relationships.push(
        `  ${getTableName(reference.foreignTable)} ${parent}--${child} ${table.name} : "${label}"`,
      );
    }

    const lines = table.columns.map((column) => {
      const keys = [
        column.primary || primary.has(column.name) ? 'PK' : undefined,
        foreign.has(column.name) ? 'FK' : undefined,
        unique.has(column.name) ? 'UK' : undefined,
      ].filter((key) => key !== undefined);
      const notNull = column.notNull ? ' "not null"' : '';
      const keyList = keys.length > 0 ? ` ${keys.join(', ')}` : '';
      // Mermaid types are one word: `timestamp with time zone` becomes `timestamp_with_time_zone`.
      return `    ${column.getSQLType().replaceAll(' ', '_')} ${column.name}${keyList}${notNull}`;
    });
    entities.push(`  ${table.name} {`, ...lines, '  }');
  }

  return ['erDiagram', ...entities, ...relationships.sort()].join('\n');
}

/** The committed page: a short header and the diagram in a Mermaid block, which GitHub renders. */
export function renderSchemaDiagramPage(schema: Record<string, unknown>): string {
  return `# Auth schema diagram

**Generated from \`apps/api/src/auth/schema.ts\`. Do not edit by hand.** Regenerate it with \`pnpm --filter @certlab/api db:diagram\` after a schema change; \`pnpm test\` fails while this page is out of date. See [api.md, Database](api.md#database).

Keys: \`PK\` primary, \`FK\` foreign, \`UK\` unique. Each relationship names its columns and its \`ON DELETE\` rule.

\`\`\`mermaid
${renderSchemaDiagram(schema)}
\`\`\`
`;
}
