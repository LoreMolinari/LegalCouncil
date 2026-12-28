import { randomBytes } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { tokenMatches } from './auth.js';
import { readJsonBody, sendBuffer, sendJson } from './http.js';

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
};

function inside(root: string, file: string): boolean {
  const path = relative(root, file);
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

async function readContained(root: string, file: string): Promise<Buffer | undefined> {
  try {
    const target = await realpath(file);
    if (!inside(root, target) || !(await stat(target)).isFile()) return undefined;
    return await readFile(target);
  } catch {
    return undefined;
  }
}

const MAX_KEY_BODY_BYTES = 1024;

/**
 * The page loads only its own files and talks only to this server, so injected markup can neither
 * run a script nor send case text elsewhere. Inline styles are allowed: the toast library adds a
 * <style> element at run time.
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');
const SECURITY_HEADERS = {
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

/**
 * A new key for the GUI link that `lc serve` prints. The page trades it for the token on every
 * load. Each server process makes its own and keeps it in memory only. It is never derived from
 * the token: a page that once held the key (say, one served by another local user who bound the
 * port while lc serve was stopped) must not get the token from a later process. `--open` also
 * writes the link to a private launcher file, which stays on disk but is useless once this process
 * ends. A new key does not stop a service worker that such a page left behind on a fixed port; see
 * docs/privacy.md.
 */
export function newGuiKey(): string {
  return randomBytes(32).toString('hex');
}

async function presentedKey(req: IncomingMessage): Promise<string | undefined> {
  const body = await readJsonBody(req, MAX_KEY_BODY_BYTES);
  return typeof body.key === 'string' ? body.key : undefined;
}

/**
 * Hands the bearer token to the served GUI page. Fetch metadata alone proves nothing, since any
 * local process can send `Sec-Fetch-Site: same-origin`, so a POST must also carry the key from
 * the GUI link that `lc serve` printed. There is deliberately no cookie and no GET: browsers send
 * a localhost cookie to every port, so a server on another port could collect and replay it. The
 * page keeps the key in sessionStorage, which is scoped to its origin (port included) and tab.
 */
async function serveToken(
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
  key: string,
): Promise<void> {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: { code: 'method_not_allowed', message: 'POST required' } });
  }
  const origin = req.headers.origin;
  const site = req.headers['sec-fetch-site'];
  if (site !== 'same-origin' || (origin !== undefined && origin !== `http://${req.headers.host}`)) {
    return sendJson(res, 403, {
      error: { code: 'forbidden_origin', message: 'Same origin required' },
    });
  }
  const presented = await presentedKey(req);
  if (presented === undefined || !tokenMatches(presented, key)) {
    return sendJson(res, 403, {
      error: { code: 'forbidden_gui_key', message: 'Open the GUI link that lc serve printed' },
    });
  }
  return sendJson(res, 200, { token }, { 'X-Content-Type-Options': 'nosniff' });
}

export async function serveGui(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  directory: string,
  access: { token: string; guiKey: string },
): Promise<void> {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
  if (pathname === '/__local-token') return serveToken(req, res, access.token, access.guiKey);
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendJson(res, 405, {
      error: { code: 'method_not_allowed', message: 'GET or HEAD required' },
    });
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return sendJson(res, 400, { error: { code: 'validation_failed', message: 'Invalid path' } });
  }
  const root = await realpath(directory);
  const file = resolve(root, `.${decoded}`);
  if (!inside(root, file) || decoded.includes('\0') || decoded.includes('\\')) {
    return sendJson(res, 404, { error: { code: 'not_found', message: 'No such resource' } });
  }
  const content = await readContained(root, file);
  const fallback =
    !content && !extname(decoded)
      ? await readContained(root, resolve(root, 'index.html'))
      : undefined;
  const body = content ?? fallback;
  if (!body)
    return sendJson(res, 404, { error: { code: 'not_found', message: 'No such resource' } });
  const type = fallback
    ? CONTENT_TYPES['.html']
    : (CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream');
  if (req.method === 'HEAD') {
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end();
    return;
  }
  return sendBuffer(res, 200, body, type, { 'X-Content-Type-Options': 'nosniff' });
}
