import pino, { type DestinationStream, type Logger } from 'pino';

const fallbackLevel = 'info';

/**
 * A level pino accepts, or `info`. Standard levels are case insensitive in
 * pino (`WARN`), so the value is lowercased; `silent` is valid. Own keys only,
 * so inherited names such as `constructor` are rejected.
 */
function validLevel(value: string | undefined): string {
  const normalized = value?.toLowerCase();
  return normalized !== undefined &&
    (normalized === 'silent' || Object.hasOwn(pino.levels.values, normalized))
    ? normalized
    : fallbackLevel;
}

export type { Logger } from 'pino';

export interface LoggerOptions {
  /** Defaults to the `LOG_LEVEL` environment variable, then `info`. */
  level?: string;
  /** Defaults to stdout (file descriptor 1). */
  destination?: DestinationStream;
}

/**
 * Creates the application logger. It writes one JSON object per line to
 * stdout (file descriptor 1) with no transport and no worker thread, so it
 * can be bundled into one file. pino is CommonJS: an ESM bundle needs a
 * `createRequire` banner, which the Lambda build (LAB-33) provides.
 * An invalid level falls back to `info` instead of crashing at startup.
 * Tests pass a `destination` to capture the lines.
 */
export function createLogger({ level, destination }: LoggerOptions = {}): Logger {
  return pino(
    {
      level: validLevel(level ?? process.env.LOG_LEVEL),
      // `base: null` drops pid and hostname; the log group already identifies the function.
      base: null,
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: {
        // Text level (`"info"`) instead of the numeric default, which is easier to filter in CloudWatch.
        level: (label) => ({ level: label }),
      },
    },
    // Synchronous: a Lambda can freeze right after the handler returns, which would lose buffered lines.
    destination ?? pino.destination({ dest: 1, sync: true }),
  );
}
