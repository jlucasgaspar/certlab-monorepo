import type { BetterAuthRateLimitOptions } from '@better-auth/core';

import type { RuntimeDatabase } from '../../../infrastructure/db/runtime-database';
import { createRateLimitStorage } from '../persistence/rate-limit-storage';
import { authRateLimitPolicy, defaultAuthRateLimit, pathFreeKey } from '../rules/rate-limits';

/** The `rateLimit` option of Better Auth: on explicitly (never through NODE_ENV), with the policy. */
export function authRateLimit(database: Pick<RuntimeDatabase, 'pool'>): BetterAuthRateLimitOptions {
  const storage = createRateLimitStorage(database);
  return {
    enabled: true,
    ...defaultAuthRateLimit,
    // Better Auth matches a custom rule by the exact path, or `*` for one segment.
    customRules: Object.fromEntries(
      authRateLimitPolicy.flatMap(({ path, rule }) =>
        rule === undefined ? [] : [[path.replace(/:[^/]+/g, '*'), rule]],
      ),
    ),
    // The concrete path of the Better Auth key becomes its policy pattern before it is stored, so
    // no token reaches the table; an unknown path rejects before any query.
    customStorage: {
      consume: async (key, rule) => storage.consume(pathFreeKey(key), rule),
    },
  };
}
