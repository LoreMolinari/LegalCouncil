/**
 * Make an error message safe to store and to show: no home paths, no key-shaped
 * strings, no SQL details, bounded length. Raw details belong in the server log.
 */

// Keys start at a word boundary, so "sk-" inside words such as "task-runner" or "risk-assessment" is kept.
const KEY_PATTERNS: RegExp[] = [
  /(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{8,}/g,
  /(?<![A-Za-z0-9])sk-(?:proj-)?[A-Za-z0-9_-]{8,}/g,
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
];

const STORAGE_ERROR = /SQLITE_|SqliteError|constraint failed|no such (table|column)/i;

const MAX_LENGTH = 300;

export function redactForStorage(
  text: string,
  home: string | undefined = process.env.HOME,
): string {
  if (STORAGE_ERROR.test(text)) return 'internal storage error (details are in the server log)';
  let out = home ? text.split(home).join('~') : text;
  for (const pattern of KEY_PATTERNS) out = out.replace(pattern, '[redacted]');
  return out.slice(0, MAX_LENGTH);
}
