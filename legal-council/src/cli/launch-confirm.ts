/**
 * The interactive launch confirmation shared by `runs launch` and `room start`: the destination
 * shown with the cost, and the cap the user types to confirm it.
 */

import process from 'node:process';
import readline from 'node:readline';
import type { LaunchDestination } from '../services/run-launch.js';
import { escapeControl } from './format.js';
import { isPlainDecimal } from './numeric-flags.js';
import { printLines, type OutputMode } from './output.js';

/** Where the calls go. The values come from settings, so they are escaped. */
export function destinationLines(destination: LaunchDestination): string[] {
  return [
    `Provider:      ${escapeControl(destination.provider)}`,
    `Model:         ${escapeControl(destination.model)}`,
    `Endpoint:      ${escapeControl(destination.baseUrl || '(none, offline mock)')}`,
  ];
}

/** Ask for one line. Resolves null when stdin closes or Ctrl+C arrives before an answer. */
export function promptLine(question: string): Promise<string | null> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let answered = false;
    rl.on('close', () => {
      if (!answered) resolve(null);
    });
    rl.on('SIGINT', () => rl.close());
    rl.question(question, (answer) => {
      answered = true;
      rl.close();
      resolve(answer.trim());
    });
  });
}

/**
 * Read the typed cap and compare it, as an amount, to the expected cap. Returns false, after
 * saying why, when the launch is cancelled.
 */
export async function capConfirmed(mode: OutputMode, expectedCap: number): Promise<boolean> {
  const typedCap = await promptLine('Cap: ');
  // Compare amounts, not strings: the summary shows the cap with two decimals.
  if (typedCap === null || !isPlainDecimal(typedCap) || Number(typedCap) !== expectedCap) {
    printLines(mode, [
      typedCap === null ? 'No answer. Launch cancelled.' : 'Input did not match. Launch cancelled.',
    ]);
    return false;
  }
  return true;
}
