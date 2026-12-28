/**
 * Local API bearer token.
 *
 * `lc serve` creates a random token on first use and stores it in a file that
 * only the current user can read. Every request except /health must present it.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import { dirname } from 'node:path';
import { apiTokenPath } from '../db/paths.js';

const TOKEN_BYTES = 32;
const MAX_TOKEN_FILE_BYTES = 1024;

/**
 * Load the token file, creating it (mode 0600) if it does not exist. Two servers starting at once
 * must agree on one token, and neither may read a half-written file, so a new token is written to
 * a private temp file and hard-linked into place: link() fails with EEXIST if another starter won.
 */
export function ensureApiToken(path: string = apiTokenPath()): string {
  if (fs.existsSync(path)) return readExistingToken(path);
  fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const token = randomBytes(TOKEN_BYTES).toString('hex');
  const temp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(temp, `${token}\n`, { mode: 0o600, flag: 'wx' });
  try {
    fs.linkSync(temp, path);
    return token;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return readExistingToken(path);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function readExistingToken(path: string): string {
  // Tighten a token file that other users could read.
  return parseToken(readTokenFile(path, true), path);
}

/**
 * Reads the token through one descriptor. A link, or a file of another user, is refused: someone
 * who could once write to the data folder may have planted it to choose the token.
 */
function readTokenFile(path: string, tighten: boolean): string {
  const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
  let fd: number;
  try {
    fd = fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw untrustedTokenFile(path);
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    const uid = process.getuid?.();
    if (!stat.isFile() || (uid !== undefined && stat.uid !== uid)) throw untrustedTokenFile(path);
    if (stat.size > MAX_TOKEN_FILE_BYTES) {
      throw new Error(
        `The API token file at ${path} is too large. Delete it to generate a new token.`,
      );
    }
    if (tighten) fs.fchmodSync(fd, 0o600);
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function untrustedTokenFile(path: string): Error {
  return new Error(
    `The API token at ${path} is not a regular file you own. Delete it to generate a new token.`,
  );
}

/** Read the token `lc serve` wrote. Never creates the file: a client-made token would not match. */
export function readApiToken(path: string = apiTokenPath()): string {
  let text: string;
  try {
    text = readTokenFile(path, false);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    throw new Error(
      `No API token at ${path}. Start the server with \`lc serve\` first; it creates the token.`,
      { cause: error },
    );
  }
  return parseToken(text, path);
}

function parseToken(text: string, path: string): string {
  const token = text.trim();
  if (token.length >= 2 * TOKEN_BYTES) return token;
  throw new Error(`The API token file at ${path} is too short. Delete it to generate a new token.`);
}

/**
 * Compare two tokens without leaking their content through timing.
 * Both inputs are hashed first so the comparison always operates on
 * fixed-length digests — the function never short-circuits on length.
 */
export function tokenMatches(presented: string, expected: string): boolean {
  const a = createHash('sha256').update(presented).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

/** A /health challenge: 32 to 128 hex characters. */
export const HEALTH_CHALLENGE_PATTERN = /^[0-9a-fA-F]{32,128}$/;

/** A socket address as both ends report it: an IPv4-mapped IPv6 address becomes plain IPv4. */
export function normalizeSocketAddress(address: string): string {
  return address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
}

/**
 * The answer to a /health challenge. A client that holds the token checks it before sending the
 * token, so a process squatting the port while `lc serve` is down never receives it. The proof
 * covers the address and port the server's own socket accepted the request on, so a squatter
 * that redirects or relays /health to the real server elsewhere cannot pass it off as its own.
 */
export function healthProof(
  token: string,
  challenge: string,
  address: string,
  port: number,
): string {
  return createHmac('sha256', token)
    .update(`legal-council-health:${challenge}|${normalizeSocketAddress(address)}|${port}`)
    .digest('hex');
}
