#!/usr/bin/env node
/**
 * Legal Council — CLI Entry Point
 *
 * Usage:
 *   lc cases create <procedure_type> <role> <start_date>
 *   lc cases upload <case_id> <file> --side <side> --classification <type>
 *   lc cases list
 *   lc cases draft-dossier <case_id>
 *   lc cases review-dossier <case_id>
 *   lc cases finalize-dossier <case_id>
 *
 *   lc runs create <case_id> <procedure_id>
 *   lc runs launch <run_id>
 *   lc runs status <run_id>
 *   lc runs results <run_id>
 *   lc runs export <run_id> <format>
 *   lc runs compare <run_id1> <run_id2>
 *
 *   lc insights show <case_id>
 *   lc insights export <case_id> <format>
 *
 *   lc corpus build <source>
 *   lc corpus status
 *
 *   lc keys set <provider> <key>
 *   lc keys list
 *   lc keys remove <provider>
 *
 *   lc config show
 *   lc config set <key> <value>
 *   lc config reset
 *
 *   lc version
 *   lc setup
 *   lc db init
 *
 * Global flags:
 *   --ndjson      Output events in NDJSON format (product API)
 *   --yes         Skip confirmation prompts
 */

import { Command } from 'commander';
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { registerCasesCommands } from './cases/index.js';
import { registerRunsCommands } from './runs/index.js';
import { registerInsightsCommands } from './insights.js';
import { registerCorpusCommands } from './corpus.js';
import { registerDemoCommands } from './demo.js';
import { registerKeysCommands, resolveSetupKey } from './keys.js';
import { registerConfigCommands } from './config.js';
import { closeDb, getCurrentVersion, openDb } from '../db/index.js';
import { hasStoredKey, storeProviderKey } from '../services/credentials.js';
import { readConfig, setConfigValue } from '../services/settings.js';
import { registerServeCommands } from './serve.js';
import { registerRoomCommands } from './room/index.js';
import { showDisclaimer, markDisclaimerShown, needsDisclaimerShow } from './disclaimer.js';
import { emitEvent, flushNdjson, outputMode, printDocument, printLines } from './output.js';
import { escapeControl } from './format.js';
import { fail } from './fail.js';
import { warnLocalhostProxy } from './localhost-warning.js';
import { VERSION } from '../version.js';

// ─── Program Setup ───────────────────────────────────────────────────────────

const program = new Command();

program
  .name('lc')
  .description('Legal Council — AI-powered mock trial simulator (CLI)')
  .version(VERSION, '-v, --version', 'Show version');

// ─── Global Options ──────────────────────────────────────────────────────────

program
  .option('--ndjson', 'Output events in NDJSON format', false)
  .option('-y, --yes', 'Skip confirmation prompts', false);

// ─── Version Subcommand ──────────────────────────────────────────────────────

program
  .command('version')
  .description('Show version information')
  .option('--json', 'Output as JSON')
  .action((options: { json?: boolean }) => {
    const mode = outputMode(program, { json: options.json });
    printDocument(mode, { name: 'legal-council', version: VERSION });
    printLines(mode, [`legal-council v${VERSION}`]);
    emitEvent(mode, 'version_shown', { version: VERSION, json: options.json });
  });

// ─── Setup Subcommand ────────────────────────────────────────────────────────

program
  .command('setup')
  .description('Initial setup — configure API key and default provider')
  .option(
    '--provider <provider>',
    'AI provider used for runs (openai|anthropic|litellm|mock)',
    'openai',
  )
  .option(
    '--key <source>',
    'Where the API key comes from: env:VAR_NAME, a path to a key file, or keychain: to reuse the key already stored for the provider',
  )
  .option('--model <model>', 'Model used for runs (for litellm: the model name on the proxy)')
  .option('--base-url <url>', 'LiteLLM proxy URL, e.g. http://127.0.0.1:4000 (litellm only)')
  .action(
    async (options: { provider?: string; key?: string; model?: string; baseUrl?: string }) => {
      const mode = outputMode(program);
      const say = (...lines: string[]): void => printLines(mode, lines);
      const provider = (options.provider ?? 'openai').toLowerCase();
      // Only providers that runs can use; keys for others can still be stored with lc keys set.
      const validProviders = ['openai', 'anthropic', 'litellm', 'mock'];
      if (!validProviders.includes(provider)) {
        fail(
          mode,
          new Error(`Unknown provider: "${provider}". Valid: ${validProviders.join(', ')}`),
        );
      }

      say(
        'Legal Council — Initial Setup',
        '─────────────────────────────────',
        `Provider: ${provider}`,
      );

      const db = openDb();
      try {
        if (options.key) {
          if (
            !options.key.startsWith('keychain:') &&
            !options.key.startsWith('env:') &&
            !existsSync(options.key)
          ) {
            fail(
              mode,
              new Error(
                '  Refusing to take a key from the command line. Use --key env:VAR_NAME or a key file, or run lc keys set <provider> to be prompted.',
              ),
            );
          }
          const rawKey = await resolveSetupKey(options.key);
          if (rawKey === undefined) {
            if (!(await hasStoredKey(provider))) {
              throw new Error(
                `no key is stored in the keychain for ${provider}. Provide the key with --key env:VAR_NAME or a key file.`,
              );
            }
            say('  Key already in keychain — using existing.');
          } else {
            const stored = await storeProviderKey(db, provider, rawKey);
            say(`  API key stored in keychain (hash: ${stored.key_hash_prefix}...)`);
          }
        }

        setConfigValue(db, 'default_provider', provider);
        if (options.model) {
          setConfigValue(db, 'default_model', options.model);
          say(`  Default model set to: ${escapeControl(options.model)}`);
        }
        if (options.baseUrl) {
          setConfigValue(db, 'litellm_base_url', options.baseUrl);
          say(`  LiteLLM proxy URL set to: ${escapeControl(options.baseUrl)}`);
          warnLocalhostProxy(options.baseUrl);
        }
        // A stored address or an environment override is the one a launch will use.
        const effectiveUrl = readConfig(db).litellm_base_url.value;
        if (provider === 'litellm' && effectiveUrl !== options.baseUrl?.trim())
          warnLocalhostProxy(effectiveUrl);
      } catch (err) {
        fail(mode, err);
      } finally {
        closeDb();
      }

      // Show disclaimer
      showDisclaimer(provider);
      markDisclaimerShown(provider);

      say(
        '',
        "Setup complete. Run 'lc cases create' to get started.",
        "Run 'lc --help' for full command reference.",
      );
      emitEvent(mode, 'setup_complete', { provider });
    },
  );

// ─── Disclaimer Hook ─────────────────────────────────────────────────────────

program.hook('preSubcommand', async (_root, subcommand) => {
  // lc room is an HTTP client of lc serve and never opens the database.
  if (subcommand.name() === 'room') return;
  const provider = readConfig(openDb()).default_provider.value;
  const globalOpts = program.opts();
  const mode = outputMode(program);
  const isNDJSON = mode === 'ndjson';

  if (!globalOpts.yes) {
    const needsShow = needsDisclaimerShow(provider);

    if (needsShow) {
      showDisclaimer(provider);
      markDisclaimerShown(provider);
    } else if (!isNDJSON && process.stdout.isTTY) {
      // Only show the "previously acknowledged" banner on a TTY.
      // When piping to --json or --ndjson, stdout is not a TTY — the banner
      // would corrupt machine-readable output.
      process.stderr.write(
        `\n${'─'.repeat(50)}\n` +
          `Disclaimer (v${VERSION}, provider: ${provider})\n` +
          `Previous session acknowledged.\n` +
          `Full disclaimer shown on first run or when settings change.\n` +
          `${'─'.repeat(50)}\n`,
      );
    }

    emitEvent(mode, 'disclaimer_shown', { version: VERSION, provider, shown: needsShow });
  }
});

program.hook('postAction', (_root, actionCommand) => {
  // The command's own `--ndjson` counts too, not only the global one.
  if (
    outputMode(program, { ndjson: actionCommand.opts().ndjson as boolean | undefined }) === 'ndjson'
  ) {
    flushNdjson();
  }
});

// ─── Register Subcommands ────────────────────────────────────────────────────

const dbCommand = program.command('db').description('Manage the local Legal Council database');
dbCommand
  .command('init')
  .description('Create the database and apply pending migrations')
  .action(() => {
    const mode = outputMode(program);
    const db = openDb();
    try {
      const version = getCurrentVersion(db);
      printLines(mode, [`Database initialized (schema version ${version}).`]);
      emitEvent(mode, 'database_initialized', { schema_version: version });
    } finally {
      closeDb();
    }
  });

registerCasesCommands(program);
registerRunsCommands(program);
registerInsightsCommands(program);
registerCorpusCommands(program);
registerDemoCommands(program);
registerKeysCommands(program);
registerConfigCommands(program);
registerServeCommands(program);
registerRoomCommands(program);

// ─── Parse ───────────────────────────────────────────────────────────────────

/**
 * True when this file is the program's entry point (the `lc` binary or
 * `node dist/cli/index.js`). Importing the module must not parse argv.
 */
function isEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  program.parse(process.argv);
}

// ─── Exports ─────────────────────────────────────────────────────────────────

export { program };
