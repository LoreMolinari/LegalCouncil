import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Canonical JSON uses ECMAScript string/number encoding, UTF-16 code-unit key order, and
 * UTF-8 when hashed. Negative zero is encoded as 0. Shared references are allowed, cycles are not.
 * Only dense ordinary arrays and plain objects with enumerable data properties are accepted.
 */
export function canonicalJson(value: unknown): string {
  return encode(value, new Set<object>());
}

function encode(value: unknown, ancestors: Set<object>): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (typeof value !== 'object') throw new Error('Not a JSON value');
  if (ancestors.has(value)) throw new Error('Cyclic JSON value');
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return encodeArray(value, ancestors);
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new Error('Not a plain JSON object');
    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => typeof key !== 'string')) throw new Error('Non-string JSON key');
    return `{${(keys as string[])
      .sort()
      .map((key) => `${JSON.stringify(key)}:${encode(property(value, key), ancestors)}`)
      .join(',')}}`;
  } finally {
    ancestors.delete(value);
  }
}

function property(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
    throw new Error('JSON properties must be enumerable data properties');
  }
  return descriptor.value as unknown;
}

function encodeArray(value: unknown[], ancestors: Set<object>): string {
  if (
    Object.getPrototypeOf(value) !== Array.prototype ||
    Reflect.ownKeys(value).length !== value.length + 1
  ) {
    throw new Error('Not a dense plain JSON array');
  }
  const parts: string[] = [];
  for (let i = 0; i < value.length; i++) parts.push(encode(property(value, String(i)), ancestors));
  return `[${parts.join(',')}]`;
}

/** SHA-256 of the canonical JSON UTF-8 bytes, in lowercase hexadecimal. */
export function canonicalJsonSha256(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

/** Verify both the canonical representation and its lowercase SHA-256 digest; malformed input fails. */
export function verifyCanonicalJson(json: unknown, digest: unknown): boolean {
  if (typeof json !== 'string' || typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest))
    return false;
  try {
    const value: unknown = JSON.parse(json);
    if (canonicalJson(value) !== json) return false;
    const expected = createHash('sha256').update(json, 'utf8').digest();
    return timingSafeEqual(expected, Buffer.from(digest, 'hex'));
  } catch {
    return false;
  }
}
