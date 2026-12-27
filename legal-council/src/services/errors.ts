/**
 * Error type shared by the CLI and the local API.
 * The code is stable and maps to an HTTP status in the API.
 */

import { LegacyIsolationError } from '../types/legacy-isolation-error.js';

export type ServiceErrorCode =
  | 'not_found'
  | 'validation'
  | 'conflict'
  | 'precondition'
  | 'consent_required'
  | 'budget_exceeded'
  | 'too_large'
  | 'unauthorized';

export class ServiceError extends Error {
  readonly code: ServiceErrorCode;

  /** `options.cause` keeps the underlying error (for example a keychain failure) for logs and callers. */
  constructor(code: ServiceErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ServiceError';
    this.code = code;
  }
}

/** Translate recognized lower-layer failures without exposing arbitrary internal details. */
export function serviceErrorFrom(err: unknown): ServiceError | undefined {
  if (err instanceof ServiceError) return err;
  if (err instanceof LegacyIsolationError) {
    return new ServiceError('precondition', new LegacyIsolationError().message, { cause: err });
  }
  return undefined;
}

/** Map service error codes to HTTP status and stable wire code. */
export const STATUS_FOR_SERVICE_CODE: Record<ServiceErrorCode, { status: number; code: string }> = {
  not_found: { status: 404, code: 'not_found' },
  validation: { status: 400, code: 'validation_failed' },
  conflict: { status: 409, code: 'conflict' },
  precondition: { status: 409, code: 'precondition_failed' },
  consent_required: { status: 428, code: 'confirmation_required' },
  too_large: { status: 413, code: 'payload_too_large' },
  budget_exceeded: { status: 409, code: 'budget_exceeded' },
  unauthorized: { status: 401, code: 'unauthorized' },
};
