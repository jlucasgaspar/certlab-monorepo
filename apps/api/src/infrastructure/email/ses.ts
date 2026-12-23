import { SendEmailCommand, SESv2Client, SESv2ServiceException } from '@aws-sdk/client-sesv2';
import { z } from 'zod';

import { SettingError, type Environment } from '../../modules/auth/settings';
import { errorTypeOf, safeTypePattern } from '../http/thrown-values';
import { EmailSendError, type EmailTransport } from './transport';

// The SES transport of stage (docs/auth-contract.md, "Email transport (decision D7)"): the SES v2
// API in us-east-1, in sandbox mode, from the sender that Terraform passes in `EMAIL_FROM`. The
// execution role may send only from that address of the `stage.certlab.app` identity.

/** SES runs in the Region of the stage account. */
export const sesRegion = 'us-east-1';

/**
 * The SES error code (such as `MessageRejected` or `AccessDeniedException`, which has no class of
 * its own), or the class name of any other error. Never the error text.
 */
function sesErrorType(error: unknown): string {
  if (error instanceof SESv2ServiceException && safeTypePattern.test(error.name)) return error.name;
  return errorTypeOf(error);
}

/** `EMAIL_FROM`, the bare sender address, such as `no-reply@stage.certlab.app`. */
export function readEmailSender(env: Environment): string {
  const value = env.EMAIL_FROM?.trim();
  if (value === undefined || value === '') throw new SettingError('EMAIL_FROM', 'missing');
  if (!z.email().safeParse(value).success) throw new SettingError('EMAIL_FROM', 'invalid');
  return value;
}

/** Sends one message, HTML and plain text, through SES. A failure keeps only the type of the SES error. */
export function createSesTransport(
  sender: string,
  client = new SESv2Client({ region: sesRegion }),
): EmailTransport {
  return {
    async send({ to, subject, html, text }) {
      const { MessageId: messageId } = await client
        .send(
          new SendEmailCommand({
            FromEmailAddress: sender,
            Destination: { ToAddresses: [to] },
            Content: {
              Simple: {
                Subject: { Data: subject, Charset: 'UTF-8' },
                Body: {
                  Html: { Data: html, Charset: 'UTF-8' },
                  Text: { Data: text, Charset: 'UTF-8' },
                },
              },
            },
          }),
        )
        .catch((error: unknown) => {
          throw new EmailSendError(sesErrorType(error));
        });
      if (messageId === undefined || messageId === '') throw new EmailSendError('NoMessageId');
      return { messageId };
    },
  };
}
