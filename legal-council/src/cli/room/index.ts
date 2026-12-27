/**
 * `lc room` — courtroom screen and terminal room commands.
 *
 * Registers the room command group; each subcommand lives in its own module
 * (`attach.ts`, `start.ts`) over the shared HTTP client (`http.ts`) and the
 * following protocol (`follow.ts`).
 */

import type { Command } from 'commander';
import { registerAttach } from './attach.js';
import { registerStart } from './start.js';

/** Register the `lc room` command group with a commander program. */
export function registerRoomCommands(program: Command): void {
  const room = program.command('room');
  room.description('Watch or start a parent run in courtroom mode');
  registerAttach(room, program);
  registerStart(room, program);
}
