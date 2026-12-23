import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { escapeHtml } from '../src/infrastructure/email/layout';
import { renderResetPasswordEmail } from '../src/infrastructure/email/reset-password';
import { supportedLanguages } from '../src/infrastructure/http/language';

// The reset email against the previews that the maintainer approved on 2026-12-21 (LAB-58),
// copied from the design system email kit into `fixtures/reset-password-email/`. The link is the
// fictitious one of the previews.

const previewUrl =
  'https://api.stage.certlab.app/auth/reset-password/EXEMPLO-TOKEN-FICTICIO' +
  '?callbackURL=https%3A%2F%2Fstage.certlab.app%2Freset-password';
const previewFontBase = '../../../fonts';

function preview(language: string, part: 'html' | 'txt') {
  return readFileSync(
    join(
      import.meta.dirname,
      'fixtures',
      'reset-password-email',
      `reset-password.${language}.${part}`,
    ),
    'utf8',
  );
}

/**
 * The preview HTML as the API sends it: without the comment at the top, which repeats every slot,
 * and with the link on the button and the fallback link, which go nowhere (`#`) in the preview.
 */
function sentFormOf(previewHtml: string) {
  return previewHtml
    .replace(/^<!DOCTYPE html>\n<!--[\s\S]*?-->\n/, '<!DOCTYPE html>\n')
    .replaceAll('href="#"', `href="${escapeHtml(previewUrl)}"`);
}

describe('the reset email', () => {
  it.each(supportedLanguages)('matches the approved %s preview in both parts', (language) => {
    const email = renderResetPasswordEmail({
      language,
      url: previewUrl,
      fontBase: previewFontBase,
    });

    expect(email.html).toBe(sentFormOf(preview(language, 'html')));
    expect(email.text).toBe(preview(language, 'txt'));
  });

  it.each([
    ['pt-BR', 'Redefina sua senha da CertLab'],
    ['en', 'Reset your CertLab password'],
  ] as const)('uses the %s subject', (language, subject) => {
    const email = renderResetPasswordEmail({ language, url: previewUrl, fontBase: '' });

    expect(email.subject).toBe(subject);
    expect(email.html).toContain(`<html lang="${language}"`);
    expect(email.html).toContain(`<title>${subject}</title>`);
  });

  it('points the button and the fallback link at the same escaped link', () => {
    const url = 'https://api.certlab.test/auth/reset-password/sentinel?callbackURL=a&b="c"';

    const email = renderResetPasswordEmail({ language: 'en', url, fontBase: '' });

    const escaped = escapeHtml(url);
    expect(email.html.split(`href="${escaped}"`)).toHaveLength(3);
    expect(email.html).toContain(`>${escaped}</a>`);
    expect(email.html).not.toContain(url);
    expect(email.text).toContain(`Reset password: ${url}`);
  });

  it('loads only the fonts, with system fallbacks, and no image or tracking', () => {
    const { html } = renderResetPasswordEmail({
      language: 'en',
      url: 'https://api.certlab.test/auth/reset-password/sentinel?callbackURL=x',
      fontBase: 'https://web.certlab.test/fonts',
    });

    expect(html).not.toMatch(/<img|background-image|<link|<script/i);
    const remote = [...html.matchAll(/url\(([^)]*)\)/g)].map((match) => match[1]);
    expect(remote).toEqual([
      'https://web.certlab.test/fonts/bricolage-grotesque-200-800-latin.woff2',
      'https://web.certlab.test/fonts/instrument-sans-400-700-latin.woff2',
      'https://web.certlab.test/fonts/dm-mono-500-latin.woff2',
    ]);
    expect(html).toContain("font-family:'Instrument Sans',-apple-system");
    expect(html).toContain("font-family:'DM Mono',ui-monospace");
  });
});
