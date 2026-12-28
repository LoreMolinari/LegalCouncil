/**
 * Strict readers for numeric flags. `parseFloat` and `Number` read `1,50` as 1, `5abc` as 5,
 * `1e1` as 10 and `""` as 0, so a mistyped amount became another one. The services check ranges.
 */

import { ServiceError } from '../services/errors.js';

const PLAIN_DECIMAL = /^\d+(\.\d+)?$/;
const WHOLE_NUMBER = /^\d+$/;

/** Whether `value` is a plain decimal such as `2` or `1.50`: no sign, exponent, hex or separators. */
export function isPlainDecimal(value: string): boolean {
  return PLAIN_DECIMAL.test(value);
}

/** A USD amount given to `flag`, such as `5` or `1.50`. */
export function parseUsdFlag(flag: string, value: string): number {
  if (!isPlainDecimal(value)) {
    throw new ServiceError(
      'validation',
      `${flag} must be a plain decimal amount in USD, such as 1.50 (got "${value}").`,
    );
  }
  return Number(value);
}

/** The `--n-runs` count, a whole number. */
export function parseRunCountFlag(value: string): number {
  if (!WHOLE_NUMBER.test(value)) {
    throw new ServiceError('validation', `--n-runs must be a whole number (got "${value}").`);
  }
  return Number(value);
}
