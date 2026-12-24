import { describe, expect, it, vi } from 'vitest';

import { SettingError } from '../src/modules/auth/settings';
import {
  createResendTransport,
  readEmailSender,
  resendEmailsUrl,
} from '../src/infrastructure/email/resend';
import { createMemoryTransport, EmailSendError } from '../src/infrastructure/email/transport';
import { errorTypeOf } from '../src/infrastructure/http/thrown-values';
import { captureLogs } from './helpers/log-capture';

// The email transport of auth (docs/auth-contract.md, "Email transport (decision D7)"), with a
// stand-in HTTP client: nothing here reaches Resend. Every address, key and text is a sentinel.

const message = {
  to: 'sentinel-recipient@certlab.test',
  subject: 'Sentinel subject',
  html: '<p>Sentinel HTML with a sentinel-token-5f2a</p>',
  text: 'Sentinel text with a sentinel-token-5f2a',
};
const sentinel = /sentinel/i;

describe('the memory transport', () => {
  it('keeps each message and sends nothing', async () => {
    const transport = createMemoryTransport();

    await expect(transport.send(message)).resolves.toEqual({ messageId: 'memory-1' });

    expect(transport.sent).toEqual([message]);
  });
});

describe('the Resend transport', () => {
  const sender = 'no-reply@stage.certlab.test';
  const apiKey = 'sentinel-resend-api-key';

  function stubFetch(answer: () => Promise<Response>) {
    const spy = vi.fn<typeof globalThis.fetch>(answer);
    return { fetch: spy, spy };
  }

  const json = (status: number, body: unknown) =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

  it('sends one message with both parts from the sender to the recipient', async () => {
    const { fetch, spy } = stubFetch(() => json(200, { id: 'resend-message-id' }));

    const sent = await createResendTransport({ sender, apiKey, fetch }).send(message);

    expect(sent).toEqual({ messageId: 'resend-message-id' });
    expect(spy).toHaveBeenCalledTimes(1);
    const [url, init] = spy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(resendEmailsUrl);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'User-Agent': 'certlab-api',
    });
    expect(JSON.parse(init.body as string)).toEqual({
      from: sender,
      to: [message.to],
      subject: message.subject,
      html: message.html,
      text: message.text,
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('keeps only the name of a Resend error, which can name the recipient', async () => {
    const logs = captureLogs();
    const { fetch } = stubFetch(() =>
      json(422, {
        statusCode: 422,
        name: 'validation_error',
        message: `Invalid to field: ${message.to}`,
      }),
    );

    const failure = await createResendTransport({ sender, apiKey, fetch })
      .send(message)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(EmailSendError);
    expect(failure).toMatchObject({ causeType: 'validation_error' });
    expect((failure as Error).message).toBe('The email was not sent (validation_error).');
    expect((failure as Error).cause).toBeUndefined();
    // What a caller logs from the failure: its type and message, never the Resend text or the key.
    logs.logger.error({ errorType: errorTypeOf(failure) }, (failure as Error).message);
    expect(logs.raw()).not.toMatch(sentinel);
  });

  it('keeps the HTTP status when the error has no usable name', async () => {
    const { fetch } = stubFetch(() =>
      Promise.resolve(new Response('<html>sentinel gateway page</html>', { status: 502 })),
    );

    await expect(createResendTransport({ sender, apiKey, fetch }).send(message)).rejects.toThrow(
      new EmailSendError('HTTP502'),
    );
  });

  it('refuses a name that is not a plain identifier', async () => {
    const { fetch } = stubFetch(() => json(403, { name: `denied for ${message.to}` }));

    await expect(createResendTransport({ sender, apiKey, fetch }).send(message)).rejects.toThrow(
      new EmailSendError('HTTP403'),
    );
  });

  it('keeps only the type of a network failure or a timeout', async () => {
    const timeout = new DOMException(`sentinel ${message.to}`, 'TimeoutError');
    const { fetch } = stubFetch(() => Promise.reject(timeout));

    await expect(createResendTransport({ sender, apiKey, fetch }).send(message)).rejects.toThrow(
      new EmailSendError('TimeoutError'),
    );
  });

  it('refuses an answer without a message id', async () => {
    const { fetch } = stubFetch(() => json(200, {}));

    await expect(createResendTransport({ sender, apiKey, fetch }).send(message)).rejects.toThrow(
      new EmailSendError('NoMessageId'),
    );
  });

  it('keeps the type of a body that cannot be read, not NoMessageId', async () => {
    const broken = new ReadableStream({
      start(controller) {
        controller.error(new TypeError(`sentinel ${message.to}`));
      },
    });
    const { fetch } = stubFetch(() => Promise.resolve(new Response(broken, { status: 200 })));

    await expect(createResendTransport({ sender, apiKey, fetch }).send(message)).rejects.toThrow(
      new EmailSendError('TypeError'),
    );
  });

  it('keeps the HTTP status of a refusal whose body cannot be read', async () => {
    const broken = new ReadableStream({
      start(controller) {
        controller.error(new TypeError(`sentinel ${message.to}`));
      },
    });
    const { fetch } = stubFetch(() => Promise.resolve(new Response(broken, { status: 401 })));

    await expect(createResendTransport({ sender, apiKey, fetch }).send(message)).rejects.toThrow(
      new EmailSendError('HTTP401'),
    );
  });

  it('refuses a body that is not JSON as an answer without a message id', async () => {
    const { fetch } = stubFetch(() => Promise.resolve(new Response('not json', { status: 200 })));

    await expect(createResendTransport({ sender, apiKey, fetch }).send(message)).rejects.toThrow(
      new EmailSendError('NoMessageId'),
    );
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
