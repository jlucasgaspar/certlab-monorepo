import type { SupportedLanguage } from '../http/language';
import { escapeHtml, renderEmailLayout } from './layout';

// The password reset email (docs/auth-contract.md, "Password reset"), with the copy that the
// maintainer approved on 2026-12-21 (LAB-58, `reset-password.json` of the design system email
// kit). The button and the fallback link carry the same single-use link.

interface ResetPasswordCopy {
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

const copy: Record<SupportedLanguage, ResetPasswordCopy> = {
  'pt-BR': {
    subject: 'Redefina sua senha da CertLab',
    preheader: 'O link vale por 1 hora e só funciona uma vez.',
    eyebrow: 'Segurança da conta',
    title: 'Redefina sua senha',
    intro:
      'Recebemos um pedido para redefinir a senha da sua conta CertLab. Use o botão abaixo para criar uma nova senha.',
    ctaLabel: 'Redefinir senha',
    details: 'Válido por 1 hora<br>Uso único: depois de usado, o link deixa de funcionar',
    detailsText: 'Válido por 1 hora. Uso único: depois de usado, o link deixa de funcionar.',
    afterNote:
      'Depois da troca, encerramos todas as sessões abertas e você entra de novo com a nova senha.',
    fallbackLabel: 'Se o botão não funcionar, copie e cole este endereço no navegador:',
    notice:
      '<b>Não pediu essa troca?</b> Ignore este e-mail. Sua senha continua a mesma e nada muda na sua conta.',
    noticeText:
      'Não pediu essa troca? Ignore este e-mail. Sua senha continua a mesma e nada muda na sua conta.',
    footer:
      'Você recebeu esta mensagem porque alguém pediu para redefinir a senha de uma conta CertLab com este endereço. E-mail automático, não responda.',
    signoff: 'Equipe CertLab',
  },
  en: {
    subject: 'Reset your CertLab password',
    preheader: 'This link is valid for 1 hour and works only once.',
    eyebrow: 'Account security',
    title: 'Reset your password',
    intro:
      'We received a request to reset the password for your CertLab account. Use the button below to create a new password.',
    ctaLabel: 'Reset password',
    details: 'Valid for 1 hour<br>Single use: once used, the link stops working',
    detailsText: 'Valid for 1 hour. Single use: once used, the link stops working.',
    afterNote:
      'After the change, we sign out every open session and you sign in again with your new password.',
    fallbackLabel: "If the button doesn't work, copy and paste this address into your browser:",
    notice:
      "<b>Didn't ask for this?</b> Ignore this email. Your password stays the same and nothing changes in your account.",
    noticeText:
      "Didn't ask for this? Ignore this email. Your password stays the same and nothing changes in your account.",
    footer:
      "You got this message because someone asked to reset the password of a CertLab account with this address. Automated email, please don't reply.",
    signoff: 'The CertLab team',
  },
};

export interface ResetPasswordEmail {
  subject: string;
  html: string;
  text: string;
}

export interface ResetPasswordEmailOptions {
  language: SupportedLanguage;
  /** The reset link, `<baseURL>/reset-password/<token>?callbackURL=<redirectTo>`. */
  url: string;
  /** Where the woff2 files of the fonts are, without a trailing slash. */
  fontBase: string;
}

/** The subject and both parts of the reset email, in the given language. */
export function renderResetPasswordEmail({
  language,
  url,
  fontBase,
}: ResetPasswordEmailOptions): ResetPasswordEmail {
  const c = copy[language];
  const html = renderEmailLayout({
    lang: language,
    subject: c.subject,
    preheader: c.preheader,
    eyebrow: c.eyebrow,
    title: c.title,
    intro: c.intro,
    ctaLabel: c.ctaLabel,
    ctaUrl: escapeHtml(url),
    details: c.details,
    fallbackLabel: c.fallbackLabel,
    fallbackUrl: escapeHtml(url),
    afterNote: c.afterNote,
    notice: c.notice,
    footer: c.footer,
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
