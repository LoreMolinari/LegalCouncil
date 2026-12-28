/**
 * `lc serve` — run the local API for the GUI. Loopback only.
 */

import type { Command } from 'commander';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, closeDb } from '../db/connection.js';
import { apiTokenPath } from '../db/paths.js';
import { recoverOrphanedRuns, retainedReservations } from '../services/run-recovery.js';
import { fail } from './fail.js';
import { escapeControl } from './format.js';
import { outputMode, printLines } from './output.js';
import {
  createApiServer,
  DEV_ALLOWED_ORIGINS,
  isLoopbackHost,
  validatedOrigins,
} from '../api/server.js';
import { ensureApiToken } from '../api/auth.js';
import { newGuiKey } from '../api/gui.js';
import { LaunchRegistry } from '../services/launch-registry.js';
import { openBrowser, writeGuiLauncher } from './open-browser.js';

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function guiDirectory(gui: boolean | undefined, open: boolean | undefined): string | undefined {
  const directory = resolve(dirname(fileURLToPath(import.meta.url)), '../../gui/dist');
  const available = existsSync(resolve(directory, 'index.html'));
  if ((gui || open) && (!available || gui === false)) {
    throw new Error('GUI build not available. Run npm run build:gui and enable --gui.');
  }
  return gui !== false && available ? directory : undefined;
}

function installShutdown(
  server: ReturnType<typeof createApiServer>,
  mode: ReturnType<typeof outputMode>,
): void {
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) process.exit(1);
    shuttingDown = true;
    printLines(mode, ['\nStopping…']);
    await server.close();
    closeDb();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

function validateAddress(mode: ReturnType<typeof outputMode>, port: string, host: string): number {
  const parsed = Number(port);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    fail(mode, new Error(`Invalid port: ${port}`));
  }
  if (!isLoopbackHost(host)) {
    fail(
      mode,
      new Error('The local API only binds to a loopback address (127.0.0.1, localhost or ::1).'),
    );
  }
  return parsed;
}

interface ServeOptions {
  port: string;
  host: string;
  allowOrigin: string[];
  gui?: boolean;
  open?: boolean;
  dev?: boolean;
}

/** The browser origins to allow, validated before the token, database or recovery is touched. */
function allowedOriginsFor(mode: ReturnType<typeof outputMode>, options: ServeOptions): string[] {
  const origins = [...(options.dev ? DEV_ALLOWED_ORIGINS : []), ...options.allowOrigin];
  try {
    validatedOrigins(origins);
  } catch (error) {
    fail(mode, error);
  }
  return origins;
}

/** The startup notice for runs whose reservation outlived their process: run id and cap only. */
function retainedReservationLines(
  runs: ReadonlyArray<{ run_id: string; cost_cap_usd: number }>,
): string[] {
  if (runs.length === 0) return [];
  return [
    `${runs.length} simulation(s) still hold their budget reservation, although the process that ran them has ended:`,
    ...runs.map((run) => `  ${escapeControl(run.run_id)}: cap ${run.cost_cap_usd} USD`),
    'This is kept on purpose, because the provider may have charged for a call that never reported back.',
    'To count the full cap as spent and free the reservation, run: lc runs release <run-id>',
    'See "Simulations that keep their reservation" in docs/troubleshooting.md.',
  ];
}

async function serve(program: Command, options: ServeOptions): Promise<void> {
  const mode = outputMode(program);
  const port = validateAddress(mode, options.port, options.host);
  const allowedOrigins = allowedOriginsFor(mode, options);
  let guiDir: string | undefined;
  try {
    guiDir = guiDirectory(options.gui, options.open);
  } catch (error) {
    fail(mode, error);
  }
  const token = ensureApiToken();
  const db = openDb();
  const registry = new LaunchRegistry();
  const recovered = recoverOrphanedRuns(db, registry);
  if (recovered > 0) {
    printLines(mode, [`Marked ${recovered} interrupted simulation(s) as errored.`]);
  }
  printLines(mode, retainedReservationLines(retainedReservations(db, registry)));
  // Lives only in this process: a restart, even with the same token file, prints a new link.
  const guiKey = newGuiKey();
  const server = createApiServer({
    db,
    token,
    allowedOrigins,
    launchRegistry: registry,
    guiDir,
    guiKey,
  });

  const address = await server.listen(port, options.host);
  printLines(mode, [`Legal Council API listening on ${address.url}/api/v1`]);
  // The key in the link is what lets the page fetch the token; see serveToken in src/api/gui.ts.
  const guiLink = `${address.url}/#key=${guiKey}`;
  if (guiDir) printLines(mode, [`Legal Council GUI: ${guiLink}`]);
  printLines(mode, [`Bearer token: read it from ${apiTokenPath()} (readable only by you).`]);
  printLines(mode, ['Stop with Ctrl+C. Active runs stop after their current act.']);
  if (options.open) openBrowser(writeGuiLauncher(guiLink));

  installShutdown(server, mode);
}

export function registerServeCommands(program: Command): void {
  program
    .command('serve')
    .description('Run the local API on a loopback address (used by the GUI)')
    .option('--port <port>', 'Port to listen on', '7411')
    .option('--host <host>', 'Loopback address to bind (127.0.0.1, localhost or ::1)', '127.0.0.1')
    .option('--gui', 'Serve the built GUI (default when available)')
    .option('--no-gui', 'Serve only the API')
    .option('--open', 'Open the GUI in a browser')
    .option(
      '--dev',
      'Allow the Vite dev server origins (http://localhost:5173, http://127.0.0.1:5173)',
    )
    .option(
      '--allow-origin <origin>',
      'Additional browser origin allowed to call the API, as scheme://host[:port] (repeatable)',
      collect,
      [],
    )
    .action((options: ServeOptions) => serve(program, options));
}
