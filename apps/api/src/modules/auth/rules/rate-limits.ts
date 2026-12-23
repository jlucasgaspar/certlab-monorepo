import { matchesPath } from '../http/routes';

// The rate limits of `/auth/*` (docs/auth-contract.md, "Rate limits", decision D8). Each rule
// counts accepted requests per trusted client IP and route pattern, in the `rate_limit` table that
// every Lambda instance shares (persistence/rate-limit-storage.ts). Better Auth receives them
// through better-auth/rate-limit.ts.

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
