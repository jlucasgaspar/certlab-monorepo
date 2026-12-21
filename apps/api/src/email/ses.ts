import { SendEmailCommand, SESv2Client, SESv2ServiceException } from '@aws-sdk/client-sesv2';

import { SettingError, type Environment } from '../auth/settings';
import { errorTypeOf } from '../http/thrown-values';
import { EmailSendError, type EmailTransport } from './transport';

// The SES transport of stage (docs/auth-contract.md, "Email transport (decision D7)"): the SES v2
// API in us-east-1, in sandbox mode, from the sender that Terraform passes in `EMAIL_FROM`. The
// execution role may send only from that address of the `stage.certlab.app` identity.

/** SES runs in the Region of the stage account. */
export const sesRegion = 'us-east-1';

const safeCodePattern = /^\w{1,64}$/;

/**
 * The SES error code (such as `MessageRejected` or `AccessDeniedException`, which has no class of
 * its own), or the class name of any other error. Never the error text.
 */
function sesErrorType(error: unknown): string {
  if (error instanceof SESv2ServiceException && safeCodePattern.test(error.name)) return error.name;
  return errorTypeOf(error);
}

const addressPattern = /^[^\s@<>",]+@[^\s@<>",]+\.[^\s@<>",]+$/;

/** `EMAIL_FROM`, the bare sender address, such as `no-reply@stage.certlab.app`. */
export function readEmailSender(env: Environment): string {
  const value = env.EMAIL_FROM?.trim();
  if (value === undefined || value === '') throw new SettingError('EMAIL_FROM', 'missing');
  if (!addressPattern.test(value)) throw new SettingError('EMAIL_FROM', 'invalid');
  return value;
}

/** Sends one plain-text message through SES. A failure keeps only the type of the SES error. */
export function createSesTransport(
  sender: string,
  client = new SESv2Client({ region: sesRegion }),
): EmailTransport {
  return {
    async send({ to, subject, text }) {
      let messageId: string | undefined;
      try {
        ({ MessageId: messageId } = await client.send(
          new SendEmailCommand({
            FromEmailAddress: sender,
            Destination: { ToAddresses: [to] },
            Content: {
              Simple: {
                Subject: { Data: subject, Charset: 'UTF-8' },
                Body: { Text: { Data: text, Charset: 'UTF-8' } },
              },
            },
          }),
        ));
      } catch (error) {
        throw new EmailSendError(sesErrorType(error));
      }
      if (messageId === undefined || messageId === '') throw new EmailSendError('NoMessageId');
      return { messageId };
    },
  };
}
