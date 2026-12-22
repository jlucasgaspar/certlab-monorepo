import type { SupportedLanguage } from '../http/language';
import {
  type LinkEmail,
  type LinkEmailCopy,
  type LinkEmailOptions,
  renderLinkEmail,
} from './layout';

// The email that confirms the address of a password sign-up (docs/auth-contract.md, "Email
// verification", LAB-74), with the copy that the maintainer approved on 2026-12-22
// (`verify-email.json` of the design system email kit) on the layout of the reset email. The
// button and the fallback link carry the same single-use link.

const copy: Record<SupportedLanguage, LinkEmailCopy> = {
  'pt-BR': {
    subject: 'Confirme seu e-mail na CertLab',
    preheader: 'O link vale por 1 hora e só funciona uma vez.',
    eyebrow: 'Confirmação de e-mail',
    title: 'Confirme seu e-mail',
    intro:
      'Falta um passo para ativar sua conta CertLab. Use o botão abaixo para confirmar que este endereço é seu.',
    ctaLabel: 'Confirmar e-mail',
    details: 'Válido por 1 hora<br>Uso único: depois de usado, o link deixa de funcionar',
    detailsText: 'Válido por 1 hora. Uso único: depois de usado, o link deixa de funcionar.',
    afterNote: 'Depois de confirmar, entre na CertLab com seu e-mail e sua senha.',
    fallbackLabel: 'Se o botão não funcionar, copie e cole este endereço no navegador:',
    notice:
      '<b>Não criou uma conta?</b> Ignore este e-mail. Sem a confirmação, ninguém entra na conta com este endereço.',
    noticeText:
      'Não criou uma conta? Ignore este e-mail. Sem a confirmação, ninguém entra na conta com este endereço.',
    footer:
      'Você recebeu esta mensagem porque alguém criou uma conta CertLab com este endereço. E-mail automático, não responda.',
    signoff: 'Equipe CertLab',
  },
  en: {
    subject: 'Confirm your CertLab email',
    preheader: 'This link is valid for 1 hour and works only once.',
    eyebrow: 'Email confirmation',
    title: 'Confirm your email',
    intro:
      'One step left to activate your CertLab account. Use the button below to confirm this address is yours.',
    ctaLabel: 'Confirm email',
    details: 'Valid for 1 hour<br>Single use: once used, the link stops working',
    detailsText: 'Valid for 1 hour. Single use: once used, the link stops working.',
    afterNote: 'After you confirm, sign in to CertLab with your email and password.',
    fallbackLabel: "If the button doesn't work, copy and paste this address into your browser:",
    notice:
      "<b>Didn't create an account?</b> Ignore this email. Without the confirmation, no one can sign in to the account with this address.",
    noticeText:
      "Didn't create an account? Ignore this email. Without the confirmation, no one can sign in to the account with this address.",
    footer:
      "You got this message because someone created a CertLab account with this address. Automated email, please don't reply.",
    signoff: 'The CertLab team',
  },
};

/**
 * The subject and both parts of the confirmation email, in the given language. The link is
 * `<baseURL>/verify-email?token=<token>&callbackURL=<destination>`.
 */
export function renderVerifyEmail(options: LinkEmailOptions): LinkEmail {
  return renderLinkEmail(copy, options);
}
