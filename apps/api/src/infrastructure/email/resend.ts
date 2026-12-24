import { z } from 'zod';

import { SettingError, type Environment } from '../../modules/auth/settings';
import { errorTypeOf, safeTypePattern } from '../http/thrown-values';
import { EmailSendError, type EmailTransport } from './transport';

// The Resend transport of stage (docs/auth-contract.md, "Email transport (decision D7)"): the Resend
// HTTP API, from the sender that Terraform passes in `EMAIL_FROM`, with a sending-only API key that
// the Lambda reads from SSM at cold start. The domain `stage.certlab.app` is verified in Resend, so
// any mailbox can receive the auth emails.

/** The Resend endpoint that sends one email. */
export const resendEmailsUrl = 'https://api.resend.com/emails';

/** Resend refuses a request without a `User-Agent` header. */
const userAgent = 'certlab-api';

/** How long a send may take before it fails, well inside the 10 s timeout of the function. */
const resendTimeoutMs = 5000;

export interface ResendTransportOptions {
  /** The bare sender address, such as `no-reply@stage.certlab.app`. */
  sender: string;
  /** The sending-only API key of stage. Never logged. */
  apiKey: string;
  /** The HTTP client. Tests pass a stand-in, so nothing reaches Resend. */
  fetch?: typeof globalThis.fetch;
}

/** `EMAIL_FROM`, the bare sender address, such as `no-reply@stage.certlab.app`. */
export function readEmailSender(env: Environment): string {
  const value = env.EMAIL_FROM?.trim();
  if (value === undefined || value === '') throw new SettingError('EMAIL_FROM', 'missing');
  if (!z.email().safeParse(value).success) throw new SettingError('EMAIL_FROM', 'invalid');
  return value;
}

/**
 * The type of a failure to reach Resend or to read its answer: the name of a `DOMException` (such
 * as `TimeoutError`) or the error type, never its message.
 */
function failureType(error: unknown): string {
  return error instanceof DOMException && safeTypePattern.test(error.name)
    ? error.name
    : errorTypeOf(error);
}

/**
 * One field of the JSON body of a Resend answer, or `undefined` when the body is not JSON. A body
 * that cannot be read, such as a connection lost after the headers, fails with its type.
 */
async function jsonField(response: Response, field: string): Promise<unknown> {
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw new EmailSendError(failureType(error));
  }
  return typeof body === 'object' && body !== null
    ? (body as Record<string, unknown>)[field]
    : undefined;
}

/**
 * The error `name` of a Resend answer (such as `validation_error` or `rate_limit_exceeded`), or
 * `HTTP<status>` when the body has none or cannot be read. Never the error message, which can name
 * the recipient.
 */
async function resendErrorType(response: Response): Promise<string> {
  const name = await jsonField(response, 'name').catch(() => undefined);
  return typeof name === 'string' && safeTypePattern.test(name)
    ? name
    : `HTTP${String(response.status)}`;
}

/** Sends one message, HTML and plain text, through Resend. A failure keeps only the error type. */
export function createResendTransport({
  sender,
  apiKey,
  fetch = globalThis.fetch,
}: ResendTransportOptions): EmailTransport {
  return {
    async send({ to, subject, html, text }) {
      let response: Response;
      try {
        response = await fetch(resendEmailsUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'User-Agent': userAgent,
          },
          body: JSON.stringify({ from: sender, to: [to], subject, html, text }),
          signal: AbortSignal.timeout(resendTimeoutMs),
        });
      } catch (error) {
        // A network failure (`TypeError`) or the timeout, a `DOMException` named `TimeoutError`:
        // only its type.
        throw new EmailSendError(failureType(error));
      }
      if (!response.ok) throw new EmailSendError(await resendErrorType(response));
      const id = await jsonField(response, 'id');
      if (typeof id !== 'string' || id === '') throw new EmailSendError('NoMessageId');
      return { messageId: id };
    },
  };
}
