import { bigint, integer, pgTable, text } from 'drizzle-orm/pg-core';

// The auth schema with one column renamed and no migration for it, so drizzle-kit
// reaches its rename prompt and the drift check must fail on it. The local export
// replaces the rateLimit of the star export.
export * from '../../src/modules/auth/persistence/schema';

export const rateLimit = pgTable('rate_limit', {
  id: text('id').primaryKey(),
  key: text('key').notNull().unique(),
  count: integer('count').notNull(),
  lastRequestAt: bigint('last_request_at', { mode: 'number' }).notNull(),
});
