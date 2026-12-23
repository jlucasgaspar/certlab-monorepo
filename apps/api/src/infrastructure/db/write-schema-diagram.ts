// Writes docs/auth-schema-diagram.md from the Drizzle auth schema. It reads only
// src/modules/auth/persistence/schema.ts and never connects to a database:
//
//   pnpm --filter @certlab/api db:diagram

import { writeFile } from 'node:fs/promises';

import * as schema from '../../modules/auth/persistence/schema';
import { renderSchemaDiagramPage, schemaDiagramPath } from './schema-diagram';

await writeFile(schemaDiagramPath, renderSchemaDiagramPage(schema));
process.stdout.write('Wrote docs/auth-schema-diagram.md.\n');
