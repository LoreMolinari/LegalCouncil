import { test as base, type BrowserContext } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { guardBrowserNetwork } from './browser-network';

function liveGateDir(): string {
  const gateDir = process.env.LC_LIVE_GATE_DIR;
  if (!gateDir) throw new Error('Live mock gate directory was not initialized');
  return gateDir;
}

/** The isolated HOME that server.mjs created for the server under test. */
function liveHome(): string {
  return readFileSync(resolve(liveGateDir(), 'home'), 'utf8');
}

/** The bearer token `lc serve` wrote to `home`, read from the file as a user would. */
export function liveToken(home = liveHome()): string {
  return readFileSync(resolve(home, '.legal-council', 'api-token'), 'utf8').trim();
}

/**
 * The key in the GUI link the server under test printed. server.mjs copies the link to the gate
 * directory; it can land just after the health check passes, so this waits briefly for it.
 */
export async function liveGuiKey(): Promise<string> {
  const file = resolve(liveGateDir(), 'gui-link');
  for (let waited = 0; !existsSync(file) && waited < 10_000; waited += 50) {
    await new Promise((done) => setTimeout(done, 50));
  }
  const key = readFileSync(file, 'utf8').split('#key=')[1] ?? '';
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('The server printed no GUI link with a key');
  return key;
}

/**
 * Puts the GUI link's key in every new tab's sessionStorage, as opening the printed link does,
 * so a plain navigation connects by itself.
 */
export async function allowGuiToken(context: BrowserContext, key: string): Promise<void> {
  await context.addInitScript((value) => {
    window.sessionStorage.setItem('legal-council.gui-key', value);
  }, key);
}

export const test = base.extend({
  context: async ({ context }, use) => {
    const blocked = await guardBrowserNetwork(context);
    await allowGuiToken(context, await liveGuiKey());
    await use(context);
    if (blocked.length) throw new Error(`External browser requests blocked: ${blocked.join(', ')}`);
  },
});

export { expect } from '@playwright/test';
