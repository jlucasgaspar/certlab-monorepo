import { defineConfig } from 'drizzle-kit';

// Only for `drizzle-kit generate` and `check`, which read the schema and the
// committed migrations and never connect to a database. No credentials here.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/modules/auth/persistence/schema.ts',
  out: './migrations',
});
