/**
 * Make an error message safe to store and to show: no home paths, no key-shaped
 * strings, no SQL details, bounded length. Raw details belong in the server log.
 */

import { homedir } from 'node:os';

// Keys start at a word boundary, so "sk-" inside words such as "task-runner" or "risk-assessment" is kept.
const KEY_PATTERNS: RegExp[] = [
  /(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{8,}/g,
  /(?<![A-Za-z0-9])sk-(?:proj-)?[A-Za-z0-9_-]{8,}/g,
  /(?<![A-Za-z0-9])sk\.mlt?[.-][A-Za-z0-9._-]{8,}/g,
  /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{30,}/g,
  /Bearer\s+[\x21-\x7e]+/gi,
];

/** The user part of a URL such as https://user:password@host, which can carry a key. */
// The scheme is bounded and cannot start mid-word, so a long run of letters stays linear.
const URL_CREDENTIALS = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/?#@]+@/gi;

const STORAGE_ERROR = /SQLITE_|SqliteError|constraint failed|no such (table|column)/i;

const MAX_LENGTH = 300;

/**
 * Replace the home directory and key-shaped strings, without cutting the text. Redact before
 * cutting: a key cut in half no longer matches its pattern.
 */
export function redactSecrets(
  text: string,
  home: string | undefined = process.env.HOME || homedir(),
): string {
  let out = home ? text.split(home).join('~') : text;
  out = out.replace(URL_CREDENTIALS, '$1[redacted]@');
  for (const pattern of KEY_PATTERNS) out = out.replace(pattern, '[redacted]');
  return out;
}

export function redactForStorage(text: string, home?: string): string {
  if (STORAGE_ERROR.test(text)) return 'internal storage error (details are in the server log)';
  return redactSecrets(text, home).slice(0, MAX_LENGTH);
}

/** Causes followed by redactError; deeper ones are dropped, which also ends a chain that loops. */
const MAX_CAUSE_DEPTH = 5;

/**
 * A copy of an error that is safe to keep as a cause: its message, stack, text fields and causes
 * pass through redactSecrets, and `secret` (a key the caller knows) is removed whatever its shape.
 * The type, name, code and other plain fields stay for debugging. Fields that hold objects are
 * dropped. A thrown value that is not an error becomes one.
 */
export function redactError(error: unknown, secret?: string, depth = 0): Error {
  const clean = (text: string): string =>
    redactSecrets(secret ? text.split(secret).join('[redacted]') : text);
  if (!(error instanceof Error)) return new Error(clean(String(error)));

  const copy = Object.setPrototypeOf(new Error(), Object.getPrototypeOf(error)) as Error;
  const fields = error as unknown as Record<string, unknown>;
  for (const name of new Set(['name', 'message', 'stack', ...Object.getOwnPropertyNames(error)])) {
    const value = fields[name];
    let safe: unknown;
    if (name === 'cause') {
      if (value === undefined || depth >= MAX_CAUSE_DEPTH) continue;
      safe = redactError(value, secret, depth + 1);
    } else if (typeof value === 'string') safe = clean(value);
    else if (typeof value === 'number' || typeof value === 'boolean') safe = value;
    else continue;
    const enumerable = Object.getOwnPropertyDescriptor(error, name)?.enumerable ?? false;
    Object.defineProperty(copy, name, {
      value: safe,
      enumerable,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}
