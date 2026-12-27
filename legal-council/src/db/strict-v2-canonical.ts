import { strictV2Decode, strictV2Encode } from '../types/strict-v2-canonical.js';

/** Decode the actual SQLite BLOB, including rejecting a UTF-8 BOM. */
export function decodeCanonicalBlob(bytes: unknown, sha256: unknown): unknown {
  if (!Buffer.isBuffer(bytes) || typeof sha256 !== 'string')
    throw new Error('Invalid strict v2 bytes');
  const json = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  return strictV2Decode({ json, sha256 });
}

/** Adapt the shared canonical-byte contract to the SQLite BLOB columns. */
export function canonicalJson(value: unknown): string {
  return strictV2Encode(value).json;
}

export function canonicalJsonSha256(value: unknown): string {
  return strictV2Encode(value).sha256;
}
