/**
 * Read a file or stream the user named, stopping one byte past a limit. A pipe, a device or a
 * /dev/fd path reports a small or zero size, so a size check before an unbounded read does not
 * bound what the read takes into memory.
 */

import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { ServiceError } from '../services/errors.js';
import { formatFileSize } from './utils.js';

/** Far above any provider key, small enough that a wrong file is refused at once. */
export const MAX_KEY_INPUT_BYTES = 16 * 1024;

/** Far above the bundled corpora (a few KB each). */
export const MAX_CORPUS_SOURCE_BYTES = 20 * 1024 * 1024;

const CHUNK_BYTES = 64 * 1024;

function tooLarge(what: string, maxBytes: number): ServiceError {
  return new ServiceError('too_large', `${what} too large (max ${formatFileSize(maxBytes)})`);
}

/**
 * Read `path` and refuse it once it holds more than `maxBytes`. With `regularFile`, a pipe, device
 * or directory is refused before reading; it is opened non-blocking so a FIFO cannot stall the
 * check. Without it, a pipe such as the `/dev/fd` path of a shell process substitution is read.
 */
export function readFileBounded(
  path: string,
  maxBytes: number,
  what: string,
  options: { regularFile?: boolean } = {},
): Buffer {
  const flags = options.regularFile
    ? constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)
    : constants.O_RDONLY;
  const fd = openSync(path, flags);
  try {
    if (options.regularFile && !fstatSync(fd).isFile()) {
      throw new ServiceError(
        'validation',
        `${what} must be a regular file, not a pipe, device or directory`,
      );
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, maxBytes + 1 - total));
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      chunks.push(chunk.subarray(0, read));
      total += read;
      if (total > maxBytes) throw tooLarge(what, maxBytes);
    }
    return Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

/** Read `stream` and refuse it once it holds more than `maxBytes`. */
export async function readStreamBounded(
  stream: AsyncIterable<Buffer | string>,
  maxBytes: number,
  what: string,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    total += bytes.length;
    if (total > maxBytes) throw tooLarge(what, maxBytes);
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, total);
}
