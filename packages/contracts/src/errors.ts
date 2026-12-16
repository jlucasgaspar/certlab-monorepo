import { z } from 'zod';

/**
 * Every error code the API returns. A flow that needs its own code adds it
 * here, in the ticket of that flow, as an explicit extension of the contract.
 */
export const errorCodes = [
  'bad_request',
  'validation_failed',
  'unauthorized',
  'forbidden',
  'not_found',
  'conflict',
  'payload_too_large',
  'unprocessable',
  'rate_limited',
  'request_failed',
  'internal_error',
] as const;

export const errorCodeSchema = z.enum(errorCodes).meta({
  id: 'ErrorCode',
  description: 'Stable, language independent error code. Clients branch on it.',
});

export type ErrorCode = z.infer<typeof errorCodeSchema>;

/**
 * The one error shape of the API: `{ error: { code, message, details? } }`.
 *
 * `code` is stable and language independent; clients branch on it.
 * `message` is localized and meant for people, never for branching.
 */
export const errorEnvelopeSchema = z
  .object({
    error: z.object({
      code: errorCodeSchema,
      message: z.string().min(1).meta({
        description: 'Human readable message in the language stated by `Content-Language`.',
      }),
      details: z
        .record(z.string(), z.unknown())
        .optional()
        .meta({ description: 'Optional structured context.' }),
    }),
  })
  .meta({
    id: 'ErrorEnvelope',
    description: 'Error envelope shared by every error produced by the API.',
    example: { error: { code: 'not_found', message: 'The requested resource was not found.' } },
  });

export type ErrorEnvelope = z.infer<typeof errorEnvelopeSchema>;

/**
 * `details` of a `validation_failed` error: where the input failed and how.
 * It never carries the submitted values.
 */
export const validationFailedDetailsSchema = z
  .object({
    issues: z.array(
      z.object({
        path: z.array(z.union([z.string(), z.number()])).meta({
          description: 'Location of the failing input, for example `["email"]`.',
        }),
        code: z
          .string()
          .min(1)
          .meta({ description: 'Validation issue code, for example `invalid_type`.' }),
      }),
    ),
  })
  .meta({
    id: 'ValidationFailedDetails',
    description: 'Details of a `validation_failed` error. Never contains the submitted values.',
  });

export type ValidationFailedDetails = z.infer<typeof validationFailedDetailsSchema>;
