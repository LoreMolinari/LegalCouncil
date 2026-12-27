import { createHash } from 'node:crypto';
import type { StrictV2Bytes } from './strict-v2-history.js';

// ECMAScript JSON number/string encoding; object keys are sorted by UTF-16 code unit.
// Reject values outside JSON, including sparse arrays, accessors and exotic objects.
function encode(value: unknown, stack: Set<object>): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (typeof value !== 'object' || stack.has(value)) throw new Error('Invalid JSON value');
  stack.add(value);
  try {
    if (Array.isArray(value)) {
      if (
        Object.getPrototypeOf(value) !== Array.prototype ||
        Reflect.ownKeys(value).length !== value.length + 1
      )
        throw new Error('Invalid JSON array');
      return `[${Array.from({ length: value.length }, (_, i) => encode(field(value, String(i)), stack)).join(',')}]`;
    }
    if (![Object.prototype, null].includes(Object.getPrototypeOf(value)))
      throw new Error('Invalid JSON object');
    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => typeof key !== 'string')) throw new Error('Invalid JSON key');
    return `{${(keys as string[])
      .sort()
      .map((key) => `${JSON.stringify(key)}:${encode(field(value, key), stack)}`)
      .join(',')}}`;
  } finally {
    stack.delete(value);
  }
}
function field(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || !descriptor.enumerable || !('value' in descriptor))
    throw new Error('Invalid JSON property');
  return descriptor.value as unknown;
}
export function strictV2Encode(value: unknown): StrictV2Bytes {
  const json = encode(value, new Set());
  return { json, sha256: createHash('sha256').update(json, 'utf8').digest('hex') };
}
export function strictV2Decode(bytes: StrictV2Bytes): unknown {
  if (
    !bytes ||
    typeof bytes !== 'object' ||
    Object.keys(bytes).sort().join(',') !== 'json,sha256' ||
    typeof bytes.json !== 'string' ||
    typeof bytes.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(bytes.sha256)
  )
    throw new Error('Invalid bytes');
  const value: unknown = JSON.parse(bytes.json);
  const encoded = strictV2Encode(value);
  if (encoded.json !== bytes.json || encoded.sha256 !== bytes.sha256)
    throw new Error('Digest mismatch');
  return value;
}
