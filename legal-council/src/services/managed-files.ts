/**
 * The managed documents directory: where uploaded copies live, and the guard that keeps every
 * stored path inside it. Shared by the case and document services, so neither imports the other.
 */

import { constants, type BigIntStats } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { documentsDir } from '../db/paths.js';
import { ServiceError } from './errors.js';

/** The managed documents root, resolved. */
export function managedRoot(): string {
  return resolve(documentsDir());
}

/** Refuses a path that is not strictly inside the managed root. */
export function assertInside(root: string, target: string): void {
  if (!target.startsWith(root + sep)) {
    throw new ServiceError(
      'validation',
      'Document path is outside the managed documents directory',
    );
  }
}

function assertUnlinkedFile(stat: BigIntStats): void {
  if (!stat.isFile() || stat.nlink !== 1n) {
    throw new ServiceError(
      'validation',
      'The managed document must be a regular file without links',
    );
  }
}

async function inspectManagedFile(target: string): Promise<BigIntStats> {
  const stat = await fsp.lstat(target, { bigint: true });
  assertUnlinkedFile(stat);
  if ((await fsp.realpath(target)) !== target) {
    throw new ServiceError(
      'validation',
      'The managed document path must not contain symbolic links',
    );
  }
  return stat;
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** Read only from the checked descriptor, never by reopening the stored path. */
export async function readManagedFile(path: string, maxBytes: number): Promise<Buffer> {
  const root = managedRoot();
  const home = resolve(homedir());
  // Resolve home aliases (for example macOS /var), not links within the app's data directory.
  const canonicalRoot = join(await fsp.realpath(home), relative(home, root));
  const stored = resolve(path);
  if (path !== stored) {
    throw new ServiceError(
      'validation',
      'The managed document path must be absolute and normalized',
    );
  }
  const target = stored.startsWith(root + sep)
    ? join(canonicalRoot, relative(root, stored))
    : stored;
  assertInside(canonicalRoot, target);

  const before = await inspectManagedFile(target);
  const file = await fsp.open(
    target,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const opened = await file.stat({ bigint: true });
    assertUnlinkedFile(opened);
    // Node has no directory-relative open. Recheck the path and bind it to the opened inode.
    const after = await inspectManagedFile(target);
    if (!sameFile(before, opened) || !sameFile(opened, after)) {
      throw new ServiceError('precondition', 'The managed document changed while opening it');
    }
    if (opened.size > BigInt(maxBytes)) {
      throw new ServiceError('too_large', `File too large (max ${maxBytes / 1024 ** 2} MB)`);
    }

    // One extra byte detects growth without letting a changed file defeat the size limit.
    const data = Buffer.alloc(Number(opened.size) + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== data.length - 1) {
      throw new ServiceError('precondition', 'The managed document changed while reading it');
    }
    return data.subarray(0, offset);
  } finally {
    await file.close();
  }
}

/** Remove a managed file. Missing files are not an error. */
export async function removeManagedFile(path: string): Promise<void> {
  await fsp.rm(path, { force: true });
}
