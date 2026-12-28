/**
 * The managed documents directory: where uploaded copies live, and the guard that keeps every
 * stored path inside it. Shared by the case and document services, so neither imports the other.
 */

import * as fs from 'node:fs';
import { constants, type BigIntStats } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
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

function linkError(): ServiceError {
  return new ServiceError(
    'validation',
    'The managed document path must not contain symbolic links',
  );
}

/**
 * Map a stored or planned managed path to its canonical form and refuse one outside the managed
 * root. Home aliases (for example macOS /var) are resolved; links within the app's data directory
 * are not, so a linked folder there leaves the path outside the root.
 */
function toCanonical(path: string, realHome: string): string {
  const root = managedRoot();
  const canonicalRoot = join(realHome, relative(resolve(homedir()), root));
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
  return target;
}

/** The canonical form of a managed path; see `toCanonical`. */
export async function canonicalManagedPath(path: string): Promise<string> {
  return toCanonical(path, await fsp.realpath(resolve(homedir())));
}

/** The synchronous form of `canonicalManagedPath`, for the synchronous upload path. */
export function canonicalManagedPathSync(path: string): string {
  return toCanonical(path, fs.realpathSync(resolve(homedir())));
}

/** Refuses a canonical managed directory reached through a symbolic link. */
async function assertUnlinkedDirectory(dir: string): Promise<void> {
  if ((await fsp.realpath(dir)) !== dir) throw linkError();
}

/** Whether the path is a link, also one whose target is missing, which `mkdir` reports as ENOENT. */
async function isLink(path: string): Promise<boolean> {
  return (await fsp.lstat(path).catch(ignoreMissing))?.isSymbolicLink() ?? false;
}

function ignoreMissing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== 'ENOENT') throw error;
}

/** Create the canonical folder of a case, checking each parent folder before writing into it. */
export async function createManagedDirectory(dir: string): Promise<void> {
  for (const folder of [dirname(dirname(dir)), dirname(dir), dir]) {
    if (await isLink(folder)) throw linkError();
    await fsp.mkdir(folder, { recursive: true, mode: 0o700 });
    await assertUnlinkedDirectory(folder);
  }
}

/** The synchronous form of `createManagedDirectory`. */
export function createManagedDirectorySync(dir: string): void {
  for (const folder of [dirname(dirname(dir)), dirname(dir), dir]) {
    if (fs.lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink()) throw linkError();
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (fs.realpathSync(folder) !== folder) throw linkError();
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
  if ((await fsp.realpath(target)) !== target) throw linkError();
  return stat;
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** Read only from the checked descriptor, never by reopening the stored path. */
export async function readManagedFile(path: string, maxBytes: number): Promise<Buffer> {
  const target = await canonicalManagedPath(path);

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

/**
 * The canonical path of a managed file that may be removed: inside the managed root, in a folder
 * not reached through a link. Undefined when its folder is gone, so there is nothing to remove.
 */
export async function removableManagedPath(path: string): Promise<string | undefined> {
  const target = await canonicalManagedPath(path);
  try {
    await assertUnlinkedDirectory(dirname(target));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  return target;
}

/** Remove a managed file after the checks of `removableManagedPath`. Missing files are not an error. */
export async function removeManagedFile(path: string): Promise<void> {
  const target = await removableManagedPath(path);
  if (target) await fsp.rm(target, { force: true });
}
