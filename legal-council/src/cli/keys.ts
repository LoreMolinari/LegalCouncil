/**
 * Keys subcommand — manage AI provider API keys.
 *
 * Keys are stored in the OS keychain. The database keeps only a hash and label.
 */

import type { Command } from 'commander';
import { existsSync } from 'node:fs';
import { MAX_KEY_INPUT_BYTES, readFileBounded, readStreamBounded } from './bounded-read.js';
import { openDb, closeDb } from '../db/connection.js';
import {
  environmentValue,
  storeProviderKey,
  removeProviderKey,
  listProviderKeyRecords,
  isKnownProvider,
  KNOWN_PROVIDERS,
} from '../services/credentials.js';
import { emitEvent, outputMode, printDocument, printLines, type OutputMode } from './output.js';
import { keyListLines } from './render.js';
import { fail } from './fail.js';

/**
 * Resolve the value given to `setup --key`: a file path or `env:VAR`. Returns undefined for
 * `keychain:`, meaning the existing keychain entry is used. Anything else is refused, never
 * returned as the key: a key file that has just disappeared must not be stored as a key.
 */
export async function resolveSetupKey(input: string): Promise<string | undefined> {
  if (input.startsWith('keychain:')) return undefined;
  if (input.startsWith('env:')) {
    const envVar = input.slice(4);
    const value = environmentValue(envVar);
    if (!value) throw new Error(`environment variable ${envVar} is not set`);
    return value;
  }
  if (existsSync(input)) {
    return readFileBounded(input, MAX_KEY_INPUT_BYTES, 'Key file').toString('utf-8').trim();
  }
  // The input is not quoted: it may be a key typed by mistake.
  throw new Error(
    'the key input must be env:VAR_NAME, keychain: or the path of an existing key file',
  );
}

/**
 * Read a key without echoing it: from stdin when piped, otherwise from a masked prompt.
 */
async function readSecret(provider: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const piped = await readStreamBounded(process.stdin, MAX_KEY_INPUT_BYTES, 'Key on stdin');
    return piped.toString('utf-8').trim();
  }
  const inquirer = (await import('inquirer')).default;
  const answer = await inquirer.prompt<{ key: string }>([
    { type: 'password', name: 'key', message: `API key for ${provider}:`, mask: '*' },
  ]);
  return answer.key.trim();
}

async function readKeyInput(
  providerLower: string,
  keyArg: string | undefined,
  mode: OutputMode,
): Promise<string> {
  if (keyArg === undefined)
    return readSecret(providerLower).catch((err: unknown) => fail(mode, err));
  if (keyArg.startsWith('keychain:')) {
    fail(mode, new Error('keychain: references cannot be stored again. Provide the key itself.'));
  }
  if (!keyArg.startsWith('env:') && !existsSync(keyArg)) {
    fail(
      mode,
      new Error(
        'Refusing to take a key from the command line. Omit the key to be prompted (or pipe it on stdin), or use env:VAR_NAME or a key file.',
      ),
    );
  }
  try {
    return (await resolveSetupKey(keyArg)) ?? '';
  } catch (err) {
    fail(mode, err);
  }
}

export function registerKeysCommands(program: Command): void {
  const keysCmd = program.command('keys');
  keysCmd.description('Manage AI provider API keys');

  // ─── keys set ──────────────────────────────────────────────────────────

  keysCmd
    .command('set <provider> [source]')
    .description(
      'Store an API key in the OS keychain. source is env:VAR_NAME or a key file; when omitted, the key is prompted for or read from stdin',
    )
    .option('--label <label>', 'Optional human-readable label')
    .option('--json', 'Output as JSON')
    .action(
      async (
        provider: string,
        keyArg: string | undefined,
        options: { label?: string; json?: boolean },
      ) => {
        const mode = outputMode(program, { json: options.json });
        const providerLower = provider.toLowerCase();
        if (!isKnownProvider(providerLower)) {
          fail(
            mode,
            new Error(`Unknown provider: "${provider}". Valid: ${KNOWN_PROVIDERS.join(', ')}`),
          );
        }

        const secret = await readKeyInput(providerLower, keyArg, mode);

        const db = openDb();
        try {
          const stored = await storeProviderKey(db, providerLower, secret, options.label);
          printDocument(mode, { provider: stored.provider, key_hash: stored.key_hash_prefix });
          printLines(mode, [
            `API key stored for provider "${providerLower}" (hash: ${stored.key_hash_prefix}...)`,
          ]);
          emitEvent(mode, 'key_set', { provider: providerLower, label: options.label });
        } catch (err) {
          fail(
            mode,
            new Error(
              `Could not store the key: ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
        } finally {
          closeDb();
        }
      },
    );

  // ─── keys list ─────────────────────────────────────────────────────────

  keysCmd
    .command('list')
    .description('List configured API key providers')
    .option('--json', 'Output as JSON')
    .action((options: { json?: boolean }) => {
      const mode = outputMode(program, { json: options.json });
      const db = openDb();
      try {
        const keys = listProviderKeyRecords(db);
        printDocument(
          mode,
          keys.map((k) => ({
            provider: k.provider,
            label: k.label,
            key_hash: k.key_hash.slice(0, 16),
            created_at: k.created_at,
          })),
        );
        printLines(
          mode,
          keys.length === 0
            ? ["No API keys configured. Use 'keys set' to add one."]
            : keyListLines(keys),
        );
        emitEvent(mode, 'keys_listed', { count: keys.length });
      } finally {
        closeDb();
      }
    });

  // ─── keys remove ───────────────────────────────────────────────────────

  keysCmd
    .command('remove <provider>')
    .description('Remove an API key for a provider')
    .action(async (provider: string) => {
      const mode = outputMode(program);
      const providerLower = provider.toLowerCase();
      const db = openDb();
      let removed: boolean;
      try {
        removed = await removeProviderKey(db, providerLower);
      } catch (err) {
        fail(
          mode,
          new Error(
            `Could not remove the key: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      } finally {
        closeDb();
      }
      if (!removed) {
        fail(mode, new Error(`No API key found for provider "${providerLower}"`));
      }
      printLines(mode, [`Removed API key for provider "${providerLower}"`]);
      emitEvent(mode, 'key_removed', { provider: providerLower });
    });
}
