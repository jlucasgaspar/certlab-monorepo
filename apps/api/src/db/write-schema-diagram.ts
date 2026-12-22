// Writes docs/auth-schema-diagram.md from the Drizzle auth schema. It reads only
// src/auth/schema.ts and never connects to a database:
//
//   pnpm --filter @certlab/api db:diagram

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import * as schema from '../auth/schema';
import { renderSchemaDiagramPage } from './schema-diagram';

const repoRoot = join(import.meta.dirname, '..', '..', '..', '..');

await writeFile(join(repoRoot, 'docs', 'auth-schema-diagram.md'), renderSchemaDiagramPage(schema));
process.stdout.write('Wrote docs/auth-schema-diagram.md.\n');
