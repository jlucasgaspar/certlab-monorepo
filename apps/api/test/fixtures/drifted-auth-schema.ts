import { pgTable, text } from 'drizzle-orm/pg-core';

// The auth schema plus one table that no committed migration creates, so the
// drift check must fail on it.
export * from '../../src/modules/auth/persistence/schema';

export const driftProbe = pgTable('drift_probe', {
  id: text('id').primaryKey(),
});
