import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

// Tables of the Better Auth 1.7.30 core schema, as its Drizzle generator
// writes them for PostgreSQL with `rateLimit.storage: 'database'`: the
// export keys are the Better Auth model and field names, which the Drizzle
// adapter resolves; the SQL names are their snake_case form. Changing a
// column here changes what Better Auth reads and writes. Each index cites the
// query that uses it; the same list is in the "Database" section of
// apps/api/README.md.

export const user = pgTable('user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: boolean('email_verified').default(false).notNull(),
  image: text('image'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at')
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

export const session = pgTable(
  'session',
  {
    id: text('id').primaryKey(),
    expiresAt: timestamp('expires_at').notNull(),
    token: text('token').notNull().unique(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .$onUpdate(() => new Date())
      .notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
  },
  // Sessions of one user: listing them, revoking them all on password reset
  // and on deletion (`WHERE user_id = $1`), and the cascade from `user`.
  (table) => [index('session_userId_idx').on(table.userId)],
);

export const account = pgTable(
  'account',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: timestamp('access_token_expires_at'),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at'),
    scope: text('scope'),
    password: text('password'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .$onUpdate(() => new Date())
      .notNull(),
  },
  // Accounts of one user: the credential account read on sign-in, reset and
  // deletion, the password update (`WHERE user_id = $1`), and the cascade from
  // `user`.
  (table) => [index('account_userId_idx').on(table.userId)],
);

export const verification = pgTable(
  'verification',
  {
    id: text('id').primaryKey(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: timestamp('expires_at').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  // Lookup, consumption and deletion of a verification value, such as a
  // password reset token, by its identifier (`WHERE identifier = $1`).
  (table) => [index('verification_identifier_idx').on(table.identifier)],
);

// Counter of the Better Auth limiter, one row per path-free key (see
// docs/auth-contract.md, "Rate limits"). The unique key is the lookup.
export const rateLimit = pgTable('rate_limit', {
  id: text('id').primaryKey(),
  key: text('key').notNull().unique(),
  count: integer('count').notNull(),
  lastRequest: bigint('last_request', { mode: 'number' }).notNull(),
});

// Admission proof for stage sign-up (docs/auth-contract.md, "Admission in
// stage"). It stores the SHA-256 hash of the invite token, never the token.
// The unique hash is the lookup of the sign-up hook; no other index is needed.
export const stageInvite = pgTable(
  'stage_invite',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    email: text('email').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // The hook compares the address Better Auth stores, which it lower-cases.
    check('stage_invite_email_normalized', sql`${table.email} = lower(btrim(${table.email}))`),
    // A lower-case hex SHA-256 digest: 64 characters.
    check('stage_invite_token_hash_sha256', sql`${table.tokenHash} ~ '^[0-9a-f]{64}$'`),
    check('stage_invite_expires_after_creation', sql`${table.expiresAt} > ${table.createdAt}`),
  ],
);
