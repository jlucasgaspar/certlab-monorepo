// The transactional email transport of auth (docs/auth-contract.md, "Email transport (decision
// D7)"). Stage sends through SES (`ses.ts`); local runs and tests keep messages in memory. A
// transport never logs: a message, its recipient and its text can carry a token or a private
// address, so callers log only the outcome and the message id.

/** One message to one recipient, always with an HTML part and a plain-text part. */
export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
}

/** What a sent message leaves behind: only the provider's message id. */
export interface EmailSent {
  messageId: string;
}

export interface EmailTransport {
  send: (message: EmailMessage) => Promise<EmailSent>;
}

/**
 * A send failed. The message carries only the type of the provider error, never its text, which
 * can name the recipient (for example an unverified address in the SES sandbox).
 */
export class EmailSendError extends Error {
  override name = 'EmailSendError';

  constructor(
    /** The type of the provider error, never its message. */
    readonly causeType: string,
  ) {
    super(`The email was not sent (${causeType}).`);
  }
}

/** A transport that keeps every message in memory, for local runs and tests. Nothing leaves. */
export function createMemoryTransport(): EmailTransport & { sent: EmailMessage[] } {
  const sent: EmailMessage[] = [];
  return {
    sent,
    send: (message) => {
      sent.push(message);
      return Promise.resolve({ messageId: `memory-${String(sent.length)}` });
    },
  };
}
