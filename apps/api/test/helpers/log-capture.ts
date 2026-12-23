import { Writable } from 'node:stream';

import { createLogger } from '../../src/infrastructure/observability/logger';

export type LogLine = Record<string, unknown>;

/** A real pino logger writing to memory, so tests read the exact JSON lines pino emits. */
export function captureLogs() {
  const chunks: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });

  return {
    logger: createLogger({ level: 'info', destination }),
    raw: () => chunks.join(''),
    lines: (): LogLine[] =>
      chunks
        .join('')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as LogLine),
  };
}
