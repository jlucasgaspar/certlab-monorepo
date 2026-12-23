export const supportedLanguages = ['en', 'pt-BR'] as const;

export type SupportedLanguage = (typeof supportedLanguages)[number];

export const fallbackLanguage: SupportedLanguage = 'en';

interface LanguageRange {
  tag: string;
  quality: number;
}

function parseAcceptLanguage(header: string): LanguageRange[] {
  const ranges: LanguageRange[] = [];

  for (const part of header.split(',')) {
    const [rawTag = '', ...params] = part.trim().split(';');
    const tag = rawTag.trim().toLowerCase();
    if (tag === '') continue;

    let quality = 1;
    for (const param of params) {
      const [name, value] = param.split('=').map((piece) => piece.trim());
      if (name?.toLowerCase() === 'q' && value !== undefined) {
        const parsed = Number(value);
        quality = Number.isNaN(parsed) ? 0 : parsed;
      }
    }

    ranges.push({ tag, quality });
  }

  // Stable sort keeps the client's order between equal qualities.
  return ranges.filter((range) => range.quality > 0).sort((a, b) => b.quality - a.quality);
}

function matchRange(tag: string): SupportedLanguage | undefined {
  const primary = tag.split('-')[0];
  if (primary === 'en') return 'en';
  if (primary === 'pt') return 'pt-BR';
  return undefined;
}

/**
 * Picks the response language from an `Accept-Language` header value
 * (RFC 9110). Matching is by primary subtag, so `en-US` selects `en` and
 * `pt` or `pt-PT` select `pt-BR`. A missing header, or one without a
 * supported language, selects the fallback `en`. The wildcard `*` selects
 * the fallback unless an explicit supported language has a higher quality.
 */
export function negotiateLanguage(acceptLanguage: string | null | undefined): SupportedLanguage {
  if (acceptLanguage === null || acceptLanguage === undefined) return fallbackLanguage;

  for (const range of parseAcceptLanguage(acceptLanguage)) {
    // A wildcard that outranks every explicit language means "any": use the fallback.
    if (range.tag === '*') return fallbackLanguage;
    const match = matchRange(range.tag);
    if (match !== undefined) return match;
  }

  return fallbackLanguage;
}
