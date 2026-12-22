import type { SupportedLanguage } from '../http/language';

// The base layout of the transactional emails, approved by the maintainer on 2026-12-21 (LAB-58):
// the `base.html` of the design system email kit, with its slots as fields. It has no images, no
// tracking and no remote content other than the fonts; clients without web fonts use the system
// stack. The comment at the top of `base.html` is left out, because it would repeat every slot,
// the link included. Change the layout in the design system first, then here.

/**
 * The slots of the layout. Every value is inserted as HTML: the copy is trusted markup of this
 * repository (`<br>`, `<b>`), and a URL must be escaped with `escapeHtml` first.
 */
export interface EmailLayoutSlots {
  afterNote: string;
  ctaLabel: string;
  ctaUrl: string;
  details: string;
  eyebrow: string;
  fallbackLabel: string;
  fallbackUrl: string;
  fontBase: string;
  footer: string;
  intro: string;
  lang: string;
  notice: string;
  preheader: string;
  subject: string;
  title: string;
}

/** Escapes a value, such as a URL, for an HTML text node or a quoted attribute. */
export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#x27;');
}

/** The HTML part of a message, filled with the slots. */
export function renderEmailLayout(s: EmailLayoutSlots): string {
  return `<!DOCTYPE html>
<html lang="${s.lang}" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${s.subject}</title>
<style>
  @font-face { font-family:'Bricolage Grotesque'; font-style:normal; font-weight:200 800; font-stretch:75% 100%; font-display:swap; src:url(${s.fontBase}/bricolage-grotesque-200-800-latin.woff2) format('woff2'); }
  @font-face { font-family:'Instrument Sans'; font-style:normal; font-weight:400 700; font-display:swap; src:url(${s.fontBase}/instrument-sans-400-700-latin.woff2) format('woff2'); }
  @font-face { font-family:'DM Mono'; font-style:normal; font-weight:500; font-display:swap; src:url(${s.fontBase}/dm-mono-500-latin.woff2) format('woff2'); }
  body { margin:0; padding:0; width:100% !important; -webkit-text-size-adjust:100%; }
  a { color:#1E44D6; }
  @media (max-width: 480px) {
    .cl-outer { padding:16px 10px !important; }
    .cl-card-pad { padding:26px 20px 24px !important; }
    .cl-title { font-size:28px !important; }
    .cl-btn { width:100% !important; }
    .cl-btn a { display:block !important; text-align:center !important; }
  }
</style>
</head>
<body style="margin:0; padding:0; background:#ECEFF6;">
  <!-- Preheader: shown in the inbox list, hidden in the message -->
  <div style="display:none; max-height:0; overflow:hidden; mso-hide:all; font-size:1px; line-height:1px; color:#ECEFF6;">${s.preheader}&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;</div>

  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#ECEFF6;">
    <tr>
      <td class="cl-outer" align="center" style="padding:32px 16px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;">

          <!-- Header: text wordmark (no image, so it shows with images off) -->
          <tr>
            <td style="padding:0 6px 18px;">
              <span role="img" aria-label="certlab" style="font-family:'Bricolage Grotesque','Arial Narrow',Arial,sans-serif; font-weight:800; font-stretch:75%; font-size:30px; line-height:1; letter-spacing:-0.025em; color:#0E1428;">certlab<span style="display:inline-block; width:13px; height:13px; margin-left:2px; border:2px solid #0E1428; border-radius:50%; background:#2D5BFF; vertical-align:baseline;"></span></span>
            </td>
          </tr>

          <!-- Card -->
          <tr>
            <td style="background:#F9FAFE; border:2px solid #0E1428; border-radius:22px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td class="cl-card-pad" style="padding:34px 36px 30px; font-family:'Instrument Sans',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif; color:#0E1428;">

                    <div style="font-family:'DM Mono',ui-monospace,Menlo,Consolas,monospace; font-size:12px; font-weight:500; letter-spacing:0.08em; text-transform:uppercase; color:#566079;">${s.eyebrow}</div>

                    <h1 class="cl-title" style="margin:10px 0 0; font-family:'Bricolage Grotesque','Arial Narrow',Arial,sans-serif; font-weight:800; font-stretch:75%; font-size:32px; line-height:0.95; letter-spacing:-0.01em; text-transform:uppercase; color:#2D5BFF;">${s.title}</h1>

                    <p style="margin:18px 0 0; font-size:16px; line-height:1.5; color:#0E1428;">${s.intro}</p>

                    <!-- Primary action: ink pill with the blue arrow dot -->
                    <table role="presentation" cellpadding="0" cellspacing="0" border="0" class="cl-btn" style="margin:26px 0 0;">
                      <tr>
                        <td style="background:#0E1428; border-radius:99px;">
                          <a href="${s.ctaUrl}" target="_blank" style="display:inline-block; padding:15px 18px 15px 28px; font-family:'Instrument Sans',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif; font-size:16px; font-weight:600; line-height:22px; color:#FFFFFF; text-decoration:none; border-radius:99px;">${s.ctaLabel}&nbsp;&nbsp;<span aria-hidden="true" style="display:inline-block; width:22px; height:22px; border-radius:50%; background:#2D5BFF; color:#FFFFFF; font-size:14px; line-height:22px; text-align:center; vertical-align:top;">&rarr;</span></a>
                        </td>
                      </tr>
                    </table>

                    <!-- Validity and single use -->
                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:22px 0 0;">
                      <tr>
                        <td style="background:#ECEFF6; border-radius:16px; padding:14px 16px; font-family:'DM Mono',ui-monospace,Menlo,Consolas,monospace; font-size:13px; font-weight:500; line-height:1.55; color:#0E1428;">${s.details}</td>
                      </tr>
                    </table>

                    <p style="margin:18px 0 0; font-size:15px; line-height:1.5; color:#0E1428;">${s.afterNote}</p>

                    <!-- Fallback link -->
                    <p style="margin:18px 0 0; font-size:14px; line-height:1.5; color:#566079;">${s.fallbackLabel}<br>
                      <a href="${s.ctaUrl}" target="_blank" style="font-family:'DM Mono',ui-monospace,Menlo,Consolas,monospace; font-size:13px; line-height:1.5; color:#1E44D6; word-break:break-all;">${s.fallbackUrl}</a></p>

                    <!-- Did not ask -->
                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0 0; border-top:1.5px solid #D5DAE8;">
                      <tr>
                        <td style="padding:18px 0 0; font-size:15px; line-height:1.5; color:#0E1428;">${s.notice}</td>
                      </tr>
                    </table>

                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="padding:18px 6px 0; font-family:'Instrument Sans',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif; font-size:13px; line-height:1.5; color:#566079;">${s.footer}</td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>
`;
}

/** The copy of an email that carries one link, in one language. */
export interface LinkEmailCopy {
  subject: string;
  preheader: string;
  eyebrow: string;
  title: string;
  intro: string;
  ctaLabel: string;
  /** HTML. */
  details: string;
  detailsText: string;
  afterNote: string;
  fallbackLabel: string;
  /** HTML. */
  notice: string;
  noticeText: string;
  footer: string;
  signoff: string;
}

export interface LinkEmail {
  subject: string;
  html: string;
  text: string;
}

export interface LinkEmailOptions {
  language: SupportedLanguage;
  /** The link of the button and of the fallback. */
  url: string;
  /** Where the woff2 files of the fonts are, without a trailing slash. */
  fontBase: string;
}

/** The subject and both parts of an email that carries one link, in the given language. */
export function renderLinkEmail(
  copy: Record<SupportedLanguage, LinkEmailCopy>,
  { language, url, fontBase }: LinkEmailOptions,
): LinkEmail {
  const c = copy[language];
  const link = escapeHtml(url);
  const html = renderEmailLayout({
    ...c,
    lang: language,
    ctaUrl: link,
    fallbackUrl: link,
    fontBase: escapeHtml(fontBase),
  });
  const text = [
    c.title.toUpperCase(),
    '',
    c.intro,
    '',
    `${c.ctaLabel}: ${url}`,
    '',
    c.detailsText,
    '',
    c.afterNote,
    '',
    c.noticeText,
    '',
    c.signoff,
    '--',
    c.footer,
    '',
  ].join('\n');
  return { subject: c.subject, html, text };
}
