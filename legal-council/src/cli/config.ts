/**
 * Config subcommand — show, set, and reset CLI configuration values.
 * Values are stored in the local database. LC_CONFIG_<KEY> environment variables
 * still override them for one process.
 */

import type { Command } from 'commander';
import { openDb, closeDb } from '../db/connection.js';
import {
  CONFIG_KEYS,
  effectiveConfig,
  readConfig,
  resetConfigValue,
  setConfigValue,
} from '../services/settings.js';
import { emitEvent, outputMode, printDocument, printLines } from './output.js';
import { escapeControl } from './format.js';
import { fail } from './fail.js';
import { warnLocalhostProxy } from './localhost-warning.js';

function withDb<T>(fn: (db: ReturnType<typeof openDb>) => T): T {
  const db = openDb();
  try {
    return fn(db);
  } finally {
    closeDb();
  }
}

function setAction(program: Command, key: string, value: string): void {
  const mode = outputMode(program);
  let stored: string;
  try {
    stored = withDb((db) => setConfigValue(db, key, value));
  } catch (err) {
    fail(mode, err);
  }
  const entry = CONFIG_KEYS.find((e) => e.key === key);
  const displayValue = entry?.sensitive ? '••••' : stored;
  printLines(mode, [`Set ${key} = ${escapeControl(displayValue)}`]);
  if (key === 'litellm_base_url') warnLocalhostProxy(stored);
  emitEvent(mode, 'config_set', { key, value: displayValue });
}

export function registerConfigCommands(program: Command): void {
  const configCmd = program.command('config');
  configCmd.description('View and manage CLI configuration');

  // config show
  configCmd
    .command('show')
    .description('Show current configuration')
    .option('--json', 'Output as JSON')
    .action((options: { json?: boolean }) => {
      const mode = outputMode(program, { json: options.json });
      const { config, readings } = withDb((db) => ({
        config: effectiveConfig(db),
        readings: readConfig(db),
      }));
      printDocument(mode, config);
      const lines = ['┌ Legal Council — Configuration ─────────────────────────────', ''];
      for (const entry of CONFIG_KEYS) {
        const reading = readings[entry.key];
        const displayValue = entry.sensitive ? maskValue(reading.value) : reading.value;
        const marker =
          reading.source === 'environment'
            ? ' (override)'
            : reading.source === 'stored'
              ? ' (stored)'
              : ' (default)';
        lines.push(
          `  ${entry.key}`,
          `    default: ${entry.default}${marker}`,
          `    current: ${escapeControl(displayValue)}`,
          `    ${entry.description}`,
          '',
        );
      }
      lines.push('└────────────────────────────────────────────────────────────────');
      printLines(mode, lines);
      emitEvent(mode, 'config_shown', { config });
    });

  // config set
  configCmd
    .command('set <key> <value>')
    .description('Set a configuration value')
    .action((key: string, value: string) => setAction(program, key, value));

  // config reset
  configCmd
    .command('reset')
    .description('Reset all configuration to defaults')
    .option('--key <key>', 'Reset only a specific key')
    .action((options: { key?: string }) => {
      const mode = outputMode(program);
      try {
        withDb((db) => resetConfigValue(db, options.key));
      } catch (err) {
        fail(mode, err);
      }
      if (options.key) {
        printLines(mode, [`Reset ${options.key} to default`]);
        emitEvent(mode, 'config_reset', { key: options.key });
      } else {
        printLines(mode, ['Reset all configuration to defaults']);
        emitEvent(mode, 'config_reset', { all: true });
      }
    });
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function maskValue(value: string): string {
  if (!value || value.length < 4) return '••••';
  return value.slice(0, 2) + '•'.repeat(Math.max(value.length - 2, 4));
}
