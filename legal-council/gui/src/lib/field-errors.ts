import { ApiError } from './api';

/**
 * The form fields (of `fields`) that an error refers to. Only validation_failed refers to fields.
 * Uses the envelope's `field` when the server sends one. Otherwise it falls back to naming the field
 * in the message, the one place message text is read. This is the only copy of that fallback.
 */
export function fieldsWithErrors<F extends string>(error: unknown, fields: readonly F[]): F[] {
  if (!(error instanceof ApiError) || error.code !== 'validation_failed') return [];
  if (error.field !== null) {
    return fields.filter((f) => f === error.field);
  }
  const message = error.message.toLowerCase();
  return fields.filter((f) => message.includes(f.toLowerCase()));
}

/** The server message when `error` refers to `field`, otherwise null. For FieldError text. */
export function fieldErrorMessage<F extends string>(error: unknown, field: F): string | null {
  if (fieldsWithErrors(error, [field]).length === 0) return null;
  return (error as ApiError).message;
}
