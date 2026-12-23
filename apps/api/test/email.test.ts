import {
  MessageRejected,
  SendEmailCommand,
  SESv2ServiceException,
  type SESv2Client,
} from '@aws-sdk/client-sesv2';
import { describe, expect, it, vi } from 'vitest';

import { SettingError } from '../src/modules/auth/settings';
import { createSesTransport, readEmailSender } from '../src/infrastructure/email/ses';
import { createMemoryTransport, EmailSendError } from '../src/infrastructure/email/transport';
import { errorTypeOf } from '../src/infrastructure/http/thrown-values';
import { captureLogs } from './helpers/log-capture';

// The email transport of auth (docs/auth-contract.md, "Email transport (decision D7)"), with a
// stand-in SES client: nothing here reaches AWS. Every address and text is a sentinel test value.

const message = {
  to: 'sentinel-recipient@certlab.test',
  subject: 'Sentinel subject',
  html: '<p>Sentinel HTML with a sentinel-token-5f2a</p>',
  text: 'Sentinel text with a sentinel-token-5f2a',
};
const sentinel = /sentinel/i;

function sesClient(send: () => Promise<unknown>) {
  const spy = vi.fn(send);
  return { client: { send: spy } as unknown as SESv2Client, send: spy };
}

describe('the memory transport', () => {
  it('keeps each message and sends nothing', async () => {
    const transport = createMemoryTransport();

    await expect(transport.send(message)).resolves.toEqual({ messageId: 'memory-1' });

    expect(transport.sent).toEqual([message]);
  });
});

describe('the SES transport', () => {
  it('sends one message with both parts from the sender to the recipient', async () => {
    const { client, send } = sesClient(() => Promise.resolve({ MessageId: 'ses-message-id' }));

    const sent = await createSesTransport('no-reply@stage.certlab.test', client).send(message);

    expect(sent).toEqual({ messageId: 'ses-message-id' });
    const [command] = send.mock.calls[0] as unknown as [SendEmailCommand];
    expect(command).toBeInstanceOf(SendEmailCommand);
    expect(command.input).toEqual({
      FromEmailAddress: 'no-reply@stage.certlab.test',
      Destination: { ToAddresses: [message.to] },
      Content: {
        Simple: {
          Subject: { Data: message.subject, Charset: 'UTF-8' },
          Body: {
            Html: { Data: message.html, Charset: 'UTF-8' },
            Text: { Data: message.text, Charset: 'UTF-8' },
          },
        },
      },
    });
  });

  it('keeps only the type of an SES error, which can name the recipient', async () => {
    const logs = captureLogs();
    const rejected = new MessageRejected({
      message: `Email address is not verified: ${message.to}`,
      $metadata: {},
    });
    const { client } = sesClient(() => Promise.reject(rejected));

    const failure = await createSesTransport('no-reply@stage.certlab.test', client)
      .send(message)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(EmailSendError);
    expect(failure).toMatchObject({ causeType: 'MessageRejected' });
    expect((failure as Error).message).toBe('The email was not sent (MessageRejected).');
    expect((failure as Error).cause).toBeUndefined();
    // What a caller logs from the failure: its type and message, never the SES text.
    logs.logger.error({ errorType: errorTypeOf(failure) }, (failure as Error).message);
    expect(logs.raw()).not.toMatch(sentinel);
  });

  it('keeps the SES code of an error without a class of its own', async () => {
    const denied = new SESv2ServiceException({
      name: 'AccessDeniedException',
      $fault: 'client',
      message: `Not authorized on identity/${message.to}`,
      $metadata: {},
    });
    const { client } = sesClient(() => Promise.reject(denied));

    await expect(
      createSesTransport('no-reply@stage.certlab.test', client).send(message),
    ).rejects.toThrow(/^The email was not sent \(AccessDeniedException\)\.$/);
  });

  it('refuses an answer without a message id', async () => {
    const { client } = sesClient(() => Promise.resolve({}));

    await expect(
      createSesTransport('no-reply@stage.certlab.test', client).send(message),
    ).rejects.toThrow(new EmailSendError('NoMessageId'));
  });
});

describe('EMAIL_FROM', () => {
  it('reads the bare sender address', () => {
    expect(readEmailSender({ EMAIL_FROM: ' no-reply@stage.certlab.test ' })).toBe(
      'no-reply@stage.certlab.test',
    );
  });

  it.each([
    [undefined, /^EMAIL_FROM is not set\.$/],
    ['', /^EMAIL_FROM is not set\.$/],
    ['sentinel-without-domain', /^EMAIL_FROM is invalid\.$/],
    ['Certlab <sentinel@certlab.test>', /^EMAIL_FROM is invalid\.$/],
    ['sentinel@certlab.test, other@certlab.test', /^EMAIL_FROM is invalid\.$/],
  ])('refuses %s, naming the setting only', (value, text) => {
    expect(() => readEmailSender({ EMAIL_FROM: value })).toThrow(SettingError);
    expect(() => readEmailSender({ EMAIL_FROM: value })).toThrow(text);
  });
});
