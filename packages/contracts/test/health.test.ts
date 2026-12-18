import { describe, expect, it } from 'vitest';

import { errorCodes, errorEnvelopeSchema, validationFailedDetailsSchema } from '../src/errors';
import { healthResponseSchema } from '../src/health';
import { meResponseSchema } from '../src/me';

describe('healthResponseSchema', () => {
  it('accepts the liveness body', () => {
    expect(healthResponseSchema.safeParse({ status: 'ok' }).success).toBe(true);
  });

  it.each([{}, { status: 'down' }, { status: 1 }])('rejects %j', (body) => {
    expect(healthResponseSchema.safeParse(body).success).toBe(false);
  });
});

describe('meResponseSchema', () => {
  it('accepts the user id', () => {
    expect(meResponseSchema.safeParse({ userId: 'user-1' }).success).toBe(true);
  });

  it.each([{}, { userId: '' }, { userId: 1 }])('rejects %j', (body) => {
    expect(meResponseSchema.safeParse(body).success).toBe(false);
  });
});

describe('errorEnvelopeSchema', () => {
  it('accepts an envelope with and without details', () => {
    expect(
      errorEnvelopeSchema.safeParse({ error: { code: 'not_found', message: 'Nope' } }).success,
    ).toBe(true);
    expect(
      errorEnvelopeSchema.safeParse({
        error: { code: 'bad_request', message: 'y', details: { field: 'a' } },
      }).success,
    ).toBe(true);
  });

  it.each(errorCodes)('accepts the shared code %s', (code) => {
    expect(errorEnvelopeSchema.safeParse({ error: { code, message: 'm' } }).success).toBe(true);
  });

  it.each([
    {},
    { error: {} },
    { error: { code: '', message: 'm' } },
    { error: { code: 'not_a_shared_code', message: 'm' } },
    { error: { code: 'not_found' } },
  ])('rejects %j', (body) => {
    expect(errorEnvelopeSchema.safeParse(body).success).toBe(false);
  });
});

describe('validationFailedDetailsSchema', () => {
  it('accepts paths and codes', () => {
    expect(
      validationFailedDetailsSchema.safeParse({
        issues: [{ path: ['items', 0, 'name'], code: 'too_small' }],
      }).success,
    ).toBe(true);
  });

  it.each([{}, { issues: [{ path: ['a'] }] }, { issues: [{ path: 'a', code: 'x' }] }])(
    'rejects %j',
    (details) => {
      expect(validationFailedDetailsSchema.safeParse(details).success).toBe(false);
    },
  );
});
