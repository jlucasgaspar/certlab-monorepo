import type { ErrorCode, ErrorEnvelope } from '@certlab/contracts/errors';
import type { Context } from 'hono';
import type { HTTPException } from 'hono/http-exception';
import type { ClientErrorStatusCode, ContentfulStatusCode } from 'hono/utils/http-status';

import { negotiateLanguage, type SupportedLanguage } from './language';

/**
 * One message per code of the shared contract, in every supported language.
 * `satisfies` fails the typecheck when a code of `@certlab/contracts/errors`
 * has no message or a message has no code there.
 */
export const errorMessages = {
  bad_request: {
    en: 'The request is invalid.',
    'pt-BR': 'A requisição é inválida.',
  },
  validation_failed: {
    en: 'The request input failed validation.',
    'pt-BR': 'Os dados da requisição não passaram na validação.',
  },
  unauthorized: {
    en: 'Authentication is required.',
    'pt-BR': 'É preciso se autenticar.',
  },
  forbidden: {
    en: 'You do not have permission to perform this action.',
    'pt-BR': 'Você não tem permissão para realizar esta ação.',
  },
  not_found: {
    en: 'The requested resource was not found.',
    'pt-BR': 'O recurso solicitado não foi encontrado.',
  },
  conflict: {
    en: 'The request conflicts with the current state of the resource.',
    'pt-BR': 'A requisição entra em conflito com o estado atual do recurso.',
  },
  payload_too_large: {
    en: 'The request body is too large.',
    'pt-BR': 'O corpo da requisição é grande demais.',
  },
  unprocessable: {
    en: 'The request could not be processed.',
    'pt-BR': 'Não foi possível processar a requisição.',
  },
  rate_limited: {
    en: 'Too many requests. Try again later.',
    'pt-BR': 'Muitas requisições. Tente novamente mais tarde.',
  },
  request_failed: {
    en: 'The request could not be completed.',
    'pt-BR': 'Não foi possível concluir a requisição.',
  },
  internal_error: {
    en: 'An unexpected error occurred.',
    'pt-BR': 'Ocorreu um erro inesperado.',
  },
} as const satisfies Record<ErrorCode, Record<SupportedLanguage, string>>;

/** The code of each 4xx status with its own code. Any other 4xx uses `request_failed`. */
export const clientErrorCodes: Partial<Record<ClientErrorStatusCode, ErrorCode>> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  413: 'payload_too_large',
  422: 'unprocessable',
  429: 'rate_limited',
};

/** Response headers of an `HTTPException` that are kept, each only with its status. */
const forwardedHeaders: Partial<Record<ClientErrorStatusCode, string>> = {
  401: 'WWW-Authenticate',
  429: 'Retry-After',
};

export function isClientErrorStatus(status: number): status is ClientErrorStatusCode {
  return status >= 400 && status <= 499;
}

export function clientErrorCode(status: ClientErrorStatusCode): ErrorCode {
  return clientErrorCodes[status] ?? 'request_failed';
}

/**
 * Builds the API error response for any error the application produces.
 * The `code` is the same in every language; `message` follows
 * `Accept-Language`, and `Content-Language` states what was delivered.
 */
export function errorResponse(
  c: Context,
  status: ContentfulStatusCode,
  code: ErrorCode,
  details?: Record<string, unknown>,
): Response {
  const language = negotiateLanguage(c.req.header('Accept-Language'));
  const body: ErrorEnvelope = {
    error: {
      code,
      message: errorMessages[code][language],
      ...(details === undefined ? {} : { details }),
    },
  };

  c.header('Content-Language', language);
  c.header('Vary', 'Accept-Language');
  return c.json(body, status);
}

/**
 * The response of an `HTTPException` with a 4xx status. It keeps the status
 * and maps it to a stable code. The exception message and the body of its
 * custom response never reach the client; of its headers, only
 * `WWW-Authenticate` on a 401 and `Retry-After` on a 429 are kept.
 */
export function clientErrorResponse(
  c: Context,
  error: HTTPException,
  status: ClientErrorStatusCode,
): Response {
  const header = forwardedHeaders[status];
  const value = header === undefined ? null : (error.res?.headers.get(header) ?? null);
  if (header !== undefined && value !== null) c.header(header, value);

  return errorResponse(c, status, clientErrorCode(status));
}
