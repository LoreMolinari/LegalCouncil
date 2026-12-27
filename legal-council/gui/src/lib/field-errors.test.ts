import { describe, expect, it } from 'vitest';
import { ApiError } from './api';
import { fieldErrorMessage, fieldsWithErrors } from './field-errors';

const FIELDS = ['n_runs', 'cap'] as const;

describe('fieldsWithErrors', () => {
  it('uses the envelope field when the server sends one', () => {
    const error = new ApiError('http', 400, 'validation_failed', 'bad value', 'cap');
    expect(fieldsWithErrors(error, FIELDS)).toEqual(['cap']);
    expect(fieldErrorMessage(error, 'cap')).toBe('bad value');
    expect(fieldErrorMessage(error, 'n_runs')).toBeNull();
  });

  it('falls back to naming the field in the message when no field is sent', () => {
    const error = new ApiError('http', 400, 'validation_failed', 'n_runs must be 1..10');
    expect(fieldsWithErrors(error, FIELDS)).toEqual(['n_runs']);
  });

  it('refers to no field for other error codes or plain errors', () => {
    expect(fieldsWithErrors(new ApiError('http', 409, 'conflict', 'cap changed'), FIELDS)).toEqual(
      [],
    );
    expect(fieldsWithErrors(new Error('cap'), FIELDS)).toEqual([]);
    expect(fieldsWithErrors(null, FIELDS)).toEqual([]);
  });
});
