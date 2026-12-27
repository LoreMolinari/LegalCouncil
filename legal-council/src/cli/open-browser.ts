import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { dataDir } from '../db/paths.js';

export function openBrowser(target: string): void {
  const command =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'rundll32' : 'xdg-open';
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', target] : [target];
  const child = spawn(command, args, { detached: true, stdio: 'ignore' });
  child.on('error', () => console.error(`Could not open a browser. Visit ${target} instead.`));
  child.unref();
}

/**
 * Write a page that redirects to `link` and return its path. The GUI link carries the key that
 * unlocks the bearer token, and any local user can read a process's argv, so the browser is
 * handed this private file instead of the link.
 */
export function writeGuiLauncher(link: string, dir: string = dataDir()): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const path = join(dir, 'gui-launcher.html');
  const target = JSON.stringify(link).replace(/</g, '\\u003c');
  const html =
    '<!doctype html><meta charset="utf-8"><title>Legal Council</title>' +
    `<script>location.replace(${target})</script>\n`;
  const temp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(temp, html, { mode: 0o600, flag: 'wx' });
  fs.renameSync(temp, path);
  return path;
}
