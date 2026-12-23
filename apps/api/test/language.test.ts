import { describe, expect, it } from 'vitest';

import { negotiateLanguage } from '../src/infrastructure/http/language';

describe('negotiateLanguage', () => {
  it.each([
    [undefined, 'en'],
    [null, 'en'],
    ['', 'en'],
    ['en', 'en'],
    ['en-US,en;q=0.9', 'en'],
    ['pt-BR', 'pt-BR'],
    ['pt-BR,pt;q=0.9,en;q=0.8', 'pt-BR'],
    ['pt', 'pt-BR'],
    ['pt-PT', 'pt-BR'],
    ['PT-br', 'pt-BR'],
    ['fr-FR,fr;q=0.9,pt-BR;q=0.5', 'pt-BR'],
    ['en;q=0.5,pt-BR;q=0.8', 'pt-BR'],
    ['fr,de;q=0.8', 'en'],
    ['*', 'en'],
    ['*;q=1,pt-BR;q=0.5', 'en'],
    ['pt-BR,*;q=0.5', 'pt-BR'],
    ['*;q=0.5,pt-BR;q=0.8', 'pt-BR'],
    ['pt-BR;q=0,en', 'en'],
    ['pt-BR;q=oops', 'en'],
  ] as const)('maps %j to %s', (header, expected) => {
    expect(negotiateLanguage(header)).toBe(expected);
  });
});
