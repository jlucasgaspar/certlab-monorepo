import { randomUUID } from 'node:crypto';

import type { RuntimeDatabase } from '../../../infrastructure/db/runtime-database';
import type { RateLimitRule } from '../rules/rate-limits';

// The counters of the `/auth/*` rate limits in the shared `rate_limit` table
// (docs/auth-contract.md, "Rate limits").

/**
 * Checks and increments the counter of a path-free key (`<ip>|<pattern>`, see `pathFreeKey`) in one
 * conditional statement, so concurrent requests
 * and instances cannot pass a stale read. A refusal reads `last_request` in a second statement for
 * `Retry-After`. The window follows Better Auth 1.7: `last_request` is the
 * last accepted request; at the limit, requests are refused until a full window has passed since
 * then, and the next one restarts the count at 1. A refusal changes nothing. A database error
 * propagates, so the request answers 500 (fail closed).
 */
export function createRateLimitStorage(database: Pick<RuntimeDatabase, 'pool'>) {
  return {
    async consume(counterKey: string, rule: RateLimitRule) {
      const now = Date.now();
      const windowMs = rule.window * 1000;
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
