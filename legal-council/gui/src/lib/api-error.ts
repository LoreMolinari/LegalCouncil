// The error every API call rejects with. Kept apart from the client so the field helpers can use it.

/**
 * - unavailable: network failure, timeout, or a 5xx without the API error envelope
 *   (for example the Vite proxy when `lc serve` is not running). status is 0 for network errors.
 * - token_missing: no token is set, so no request was sent. status is 401.
 * - http: the server answered with an error. Branch on `code`, never on `message`.
 */
type ApiErrorKind = 'unavailable' | 'token_missing' | 'http';

export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status: number;
  readonly code: string;
  /** Form field a validation_failed refers to, when the server names one. Null otherwise. */
  readonly field: string | null;

  constructor(
    kind: ApiErrorKind,
    status: number,
    code: string,
    message: string,
    field: string | null = null,
  ) {
    super(message);
    this.name = 'ApiError';
    this.kind = kind;
    this.status = status;
    this.code = code;
    this.field = field;
  }
}
