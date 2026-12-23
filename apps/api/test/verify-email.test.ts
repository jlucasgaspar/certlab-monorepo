import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { escapeHtml } from '../src/infrastructure/email/layout';
import { renderVerifyEmail } from '../src/infrastructure/email/verify-email';
import { supportedLanguages } from '../src/infrastructure/http/language';

// The confirmation email against the previews that the maintainer approved on 2026-12-22
// (LAB-74), copied from the design system email kit into `fixtures/verify-email/`. The link is the
// fictitious one of the previews.

const previewUrl =
  'https://api.stage.certlab.app/auth/verify-email?token=EXEMPLO-TOKEN-FICTICIO' +
  '&callbackURL=https%3A%2F%2Fstage.certlab.app%2Fsign-in';
const previewFontBase = '../../../fonts';

function preview(language: string, part: 'html' | 'txt') {
  return readFileSync(
    join(import.meta.dirname, 'fixtures', 'verify-email', `verify-email.${language}.${part}`),
    'utf8',
  );
}

/** The preview HTML as the API sends it, as for the reset email. */
function sentFormOf(previewHtml: string) {
  return previewHtml
    .replace(/^<!DOCTYPE html>\n<!--[\s\S]*?-->\n/, '<!DOCTYPE html>\n')
    .replaceAll('href="#"', `href="${escapeHtml(previewUrl)}"`);
}

describe('the confirmation email', () => {
  it.each(supportedLanguages)('matches the approved %s preview in both parts', (language) => {
    const email = renderVerifyEmail({ language, url: previewUrl, fontBase: previewFontBase });

    expect(email.html).toBe(sentFormOf(preview(language, 'html')));
    expect(email.text).toBe(preview(language, 'txt'));
  });

  it.each([
    ['pt-BR', 'Confirme seu e-mail na CertLab'],
    ['en', 'Confirm your CertLab email'],
  ] as const)('uses the %s subject', (language, subject) => {
    const email = renderVerifyEmail({ language, url: previewUrl, fontBase: '' });

    expect(email.subject).toBe(subject);
    expect(email.html).toContain(`<title>${subject}</title>`);
  });
});
