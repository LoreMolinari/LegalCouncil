/**
 * Unified error/exit helper for CLI commands.
 *
 * Prints a single `Error:` prefix to stderr, emits an NDJSON error event when a
 * stream is active, and sets `process.exitCode` so the process exits non-zero.
 * Replaces the four local `fail*` copies and every inline `process.exit(1)` in
 * the CLI.
 *
 * Usage in a command action:
 *   try { … } catch (err) { fail(mode, err); }
 */

import { emitEvent, type OutputMode } from './output.js';
import { escapeControl } from './format.js';
import { closeDb } from '../db/connection.js';
import { ServiceError } from '../services/errors.js';

/**
 * Print an error and set the exit code to 1. The error event goes to stdout only in
 * ndjson mode; the human message always goes to stderr.
 *
 * @param mode — the command's output mode (see `outputMode`)
 * @param err — the caught error (ServiceError, Error, or any value)
 */
export function fail(mode: OutputMode, err: unknown): never {
  // Messages can quote untrusted input, such as a file name or a run id, so the terminal copy is
  // escaped. The NDJSON event keeps the raw text; JSON encoding already makes it inert.
  if (err instanceof ServiceError) {
    console.error(escapeControl(err.message));
    emitEvent(mode, 'cli_error', { error: err.message, kind: err.code });
  } else if (err instanceof Error) {
    console.error(`Error: ${escapeControl(err.message)}`);
    emitEvent(mode, 'cli_error', { error: err.message });
  } else {
    console.error(`Error: ${escapeControl(String(err))}`);
    emitEvent(mode, 'cli_error', { error: String(err) });
  }
  closeDb();
  process.exitCode = 1;
  process.exit(1);
}
