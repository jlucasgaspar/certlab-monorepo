import { describe, expect, it } from 'vitest';

import { createLogger } from '../src/infrastructure/observability/logger';

describe('createLogger level', () => {
  it.each([
    ['debug', 'debug'],
    ['silent', 'silent'],
    ['verbose', 'info'],
    ['INFO', 'info'],
    ['WARN', 'warn'],
    ['constructor', 'info'],
    ['toString', 'info'],
    ['', 'info'],
    [undefined, 'info'],
  ])('maps %j to %s without throwing', (level, expected) => {
    const original = process.env.LOG_LEVEL;
    process.env.LOG_LEVEL = level;
    try {
      expect(createLogger({ destination: { write: () => undefined } }).level).toBe(expected);
    } finally {
      if (original === undefined) delete process.env.LOG_LEVEL;
      else process.env.LOG_LEVEL = original;
    }
  });
});
