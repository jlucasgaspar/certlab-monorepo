import { randomUUID } from 'node:crypto';

import type { BetterAuthRateLimitOptions } from '@better-auth/core';

import type { RuntimeDatabase } from '../infrastructure/db/runtime-database';
import { matchesPath } from './routes';

// The rate limits of `/auth/*` (docs/auth-contract.md, "Rate limits", decision D8). Each rule
// counts accepted requests per trusted client IP and route pattern, in the `rate_limit` table that
// every Lambda instance shares.

export interface RateLimitRule {
  /** Seconds. */
  window: number;
  max: number;
}

/** The rule of every route without its own row: 100 requests in 10 s, the library default. */
export const defaultAuthRateLimit: RateLimitRule = { window: 10, max: 100 };

/**
 * One entry per Better Auth route pattern of the route matrix, the enabled rows and the ones a later
 * ticket enables. A route without `rule` gets the default. The pattern, never the concrete path,
 * goes into the counter key, so no token is stored. A path that matches no entry fails closed, so
 * a route that is enabled without an entry here answers 500 instead of counting by its path.
 */
export const authRateLimitPolicy: readonly { path: string; rule?: RateLimitRule }[] = [
  { path: '/sign-in/email', rule: { window: 60, max: 5 } },
  { path: '/sign-up/email', rule: { window: 10 * 60, max: 5 } },
  { path: '/get-session' },
  { path: '/sign-out' },
  { path: '/request-password-reset', rule: { window: 15 * 60, max: 3 } },
  { path: '/reset-password', rule: { window: 15 * 60, max: 5 } },
  { path: '/reset-password/:token' },
  { path: '/delete-user', rule: { window: 10 * 60, max: 3 } },
  { path: '/sign-in/social', rule: { window: 60, max: 10 } },
  { path: '/callback/:providerId', rule: { window: 60, max: 10 } },
  { path: '/verify-email' },
  { path: '/send-verification-email', rule: { window: 15 * 60, max: 3 } },
];

/** A path under `/auth` that no entry of the policy covers. */
export class UnknownRateLimitRouteError extends Error {
  override name = 'UnknownRateLimitRouteError';
}

/**
 * Replaces the concrete path of a Better Auth key (`<ip>|<path>`) with its policy pattern, for
 * example `/reset-password/:token`. The IP holds no `|`, so the first one splits the key.
 */
export function pathFreeKey(key: string): string {
  const separator = key.indexOf('|');
  const path = key.slice(separator + 1);
  const entry = authRateLimitPolicy.find((row) => matchesPath(row.path, path));
  if (separator < 0 || entry === undefined) throw new UnknownRateLimitRouteError();
  return `${key.slice(0, separator)}|${entry.path}`;
}

/**
 * Checks and increments the counter of a key in one conditional statement, so concurrent requests
 * and instances cannot pass a stale read. A refusal reads `last_request` in a second statement for
 * `Retry-After`. The window follows Better Auth 1.7: `last_request` is the
 * last accepted request; at the limit, requests are refused until a full window has passed since
 * then, and the next one restarts the count at 1. A refusal changes nothing. A database error
 * propagates, so the request answers 500 (fail closed).
 */
function createRateLimitStorage(database: Pick<RuntimeDatabase, 'pool'>) {
  return {
    async consume(key: string, rule: RateLimitRule) {
      const now = Date.now();
      const windowMs = rule.window * 1000;
      const counterKey = pathFreeKey(key);
      const accepted = await database.pool.query(
        `INSERT INTO rate_limit (id, key, count, last_request)
         VALUES ($1, $2, 1, $3::bigint)
         ON CONFLICT (key) DO UPDATE SET
           count = CASE WHEN $3::bigint - rate_limit.last_request >= $4::bigint
                        THEN 1 ELSE rate_limit.count + 1 END,
           last_request = GREATEST(rate_limit.last_request, $3::bigint)
         WHERE $3::bigint - rate_limit.last_request >= $4::bigint OR rate_limit.count < $5
         RETURNING 1`,
        [randomUUID(), counterKey, now, windowMs, rule.max],
      );
      if (accepted.rowCount === 1) return { allowed: true, retryAfter: null };
      // A new statement, so it sees the `last_request` of a concurrent acceptance that the
      // conditional update above waited for; the snapshot of that statement predates it.
      const { rows } = await database.pool.query<{ last_request: string }>(
        'SELECT last_request FROM rate_limit WHERE key = $1',
        [counterKey],
      );
      // Without the row (a concurrent insert outside this snapshot), Better Auth uses the window.
      const lastRequest = rows[0]?.last_request;
      // From the end of the read, and at least 1 s if the window ended during it.
      const readAt = Date.now();
      const retryAfter =
        lastRequest === undefined
          ? null
          : Math.max(1, Math.ceil((Number(lastRequest) + windowMs - readAt) / 1000));
      return { allowed: false, retryAfter };
    },
  };
}

/** The `rateLimit` option of Better Auth: on explicitly (never through NODE_ENV), with the policy. */
export function authRateLimit(database: Pick<RuntimeDatabase, 'pool'>): BetterAuthRateLimitOptions {
  return {
    enabled: true,
    ...defaultAuthRateLimit,
    // Better Auth matches a custom rule by the exact path, or `*` for one segment.
    customRules: Object.fromEntries(
      authRateLimitPolicy.flatMap(({ path, rule }) =>
        rule === undefined ? [] : [[path.replace(/:[^/]+/g, '*'), rule]],
      ),
    ),
    customStorage: createRateLimitStorage(database),
  };
}
