/** Write an export or report so only the user can read it. */

import * as fs from 'node:fs';

/** The process's own descriptors: whatever they point at, the user's shell set them up. */
const OWN_DESCRIPTOR = /^\/(?:dev\/(?:(stdout)|(stderr)|fd\/(\d+))|proc\/self\/fd\/(\d+))$/;

/**
 * Write an export readable only by the user: transcripts and insights quote client documents.
 * Overwrites the user's own regular file and fixes its mode at 0600 before any content lands.
 *
 * Refuses a symlink to a regular file, a file another user owns, and a file with more than one
 * hard link: on macOS /tmp does not protect symlinks, and any user may hard-link a file they do
 * not own, so another user could point the path at a file of theirs. Refuses anything that is
 * not a regular file or a character device the user owns (or /dev/null): another user's FIFO
 * would receive the export, or block the open forever. The open is non-blocking and the checks
 * repeat on the open descriptor, so a path swapped after the first check is refused before the
 * file is truncated or written. /dev/stdout and the other descriptor paths keep working.
 */
export function writePrivateFile(path: string, content: string | Buffer): void {
  const data = typeof content === 'string' ? Buffer.from(content) : content;
  const own = ownDescriptor(path);
  if (own !== null) {
    writeAll(own, data);
    return;
  }
  const existing = lstatOrNull(path);
  const viaLink = existing?.isSymbolicLink() ?? false;
  if (existing) refuseTarget(path, viaLink ? linkTarget(path) : existing, viaLink);
  const fd = openForExport(path, viaLink);
  try {
    const stat = fs.fstatSync(fd);
    refuseTarget(path, stat, viaLink);
    if (stat.isFile()) {
      fs.fchmodSync(fd, 0o600);
      fs.ftruncateSync(fd, 0);
    }
    writeAll(fd, data);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The descriptor number a path like /dev/stdout names, or null for any other path. The caller
 * writes to it directly: on Linux, reopening the path fails with ENXIO when it is a socket.
 */
function ownDescriptor(path: string): number | null {
  const match = OWN_DESCRIPTOR.exec(path);
  if (!match) return null;
  if (match[1]) return 1;
  if (match[2]) return 2;
  return Number(match[3] ?? match[4]);
}

/** Throw unless `stat` (of the path, or of what its symlink points at) is a safe target. */
function refuseTarget(path: string, stat: fs.Stats, viaLink: boolean): void {
  if (stat.isFile()) {
    if (viaLink) throw refusal(path, 'it is a symbolic link');
    if (!ownedByUser(stat)) throw refusal(path, 'another user owns it');
    if (stat.nlink > 1) throw refusal(path, 'it has another hard link');
    return;
  }
  if (!stat.isCharacterDevice()) throw refusal(path, 'it is not a regular file');
  if (!ownedByUser(stat) && !isNullDevice(stat)) throw refusal(path, 'another user owns it');
}

function linkTarget(path: string): fs.Stats {
  try {
    return fs.statSync(path);
  } catch {
    throw refusal(path, 'it is a symbolic link');
  }
}

function isNullDevice(stat: fs.Stats): boolean {
  try {
    return stat.rdev === fs.statSync('/dev/null').rdev;
  } catch {
    return false;
  }
}

/** Through a link: no O_CREAT, so a regular file behind it is refused untouched. */
function openForExport(path: string, viaLink: boolean): number {
  try {
    return viaLink
      ? fs.openSync(path, fs.constants.O_WRONLY | NONBLOCK)
      : fs.openSync(path, PRIVATE_WRITE_FLAGS, 0o600);
  } catch (error) {
    // ELOOP: O_NOFOLLOW met a symlink made after the lstat. ENOENT through a link: it dangles.
    // ENXIO: a FIFO with no reader was swapped in after the lstat.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || (viaLink && code === 'ENOENT')) {
      throw refusal(path, 'it is a symbolic link');
    }
    if (code === 'ENXIO') throw refusal(path, 'it is not a regular file');
    throw error;
  }
}

/** The descriptor is non-blocking, so a terminal may take the write in pieces. */
function writeAll(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) {
    try {
      offset += fs.writeSync(fd, data, offset);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

const NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

const PRIVATE_WRITE_FLAGS =
  fs.constants.O_WRONLY | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0) | NONBLOCK;

function lstatOrNull(path: string): fs.Stats | null {
  try {
    return fs.lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function ownedByUser(stat: fs.Stats): boolean {
  return process.getuid === undefined || stat.uid === process.getuid();
}

function refusal(path: string, reason: string): Error {
  return new Error(`Refusing to write the export to ${path}: ${reason}.`);
}
