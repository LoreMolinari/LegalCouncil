import { strictV2Encode } from '../types/strict-v2-canonical.js';
import { decodeCanonicalBlob } from './strict-v2-canonical.js';

// ── Error messages ──────────────────────────────────────────────────────────
export const ERR_INCOMPLETE = 'Incomplete strict v2 record';
const ERR_CHECKSUM = 'Checksum mismatch in strict v2 record';

// ── Helpers ─────────────────────────────────────────────────────────────────

export function insist(cond: unknown, msg?: string): asserts cond {
  if (!cond) throw new Error(msg ?? ERR_INCOMPLETE);
}

export function strictObject(value: unknown, msg?: string): Record<string, unknown> {
  insist(value && typeof value === 'object' && !Array.isArray(value), msg ?? ERR_INCOMPLETE);
  return value as Record<string, unknown>;
}

export function strictSame(left: unknown, right: unknown): boolean {
  return strictV2Encode(left).json === strictV2Encode(right).json;
}

// ── BLOB decoding ───────────────────────────────────────────────────────────

/** Decode a canonical SQLite BLOB and verify its SHA-256 digest. */
export function decodeBlob(bytes: Buffer, sha256: string): unknown {
  insist(Buffer.isBuffer(bytes), `${ERR_INCOMPLETE}: BLOB is a Buffer`);
  insist(typeof sha256 === 'string', `${ERR_INCOMPLETE}: SHA-256 is a string`);
  insist(/^[0-9a-f]{64}$/.test(sha256), `${ERR_CHECKSUM}: bad SHA-256`);
  try {
    return decodeCanonicalBlob(bytes, sha256);
  } catch {
    throw new Error(`${ERR_INCOMPLETE}: canonical decode failed`);
  }
}

export function decodeRowBlob(row: Record<string, unknown>, name: string): unknown {
  return decodeBlob(row[`${name}_bytes`] as Buffer, row[`${name}_sha256`] as string);
}
