/**
 * Helpers for the CLI behaviour-contract suite (`tests/cli/contract.test.ts`).
 *
 * Every run drives the compiled dispatcher `dist/cli/index.js` as a child process in a
 * temporary HOME, with `tests/helpers/cli-keychain-preload.mjs` replacing the OS keychain
 * with a JSON file under that HOME. The suite never touches the user's HOME, database or
 * keychain, and never calls a provider.
 *
 * The extraction helpers tolerate today's stdout layout: the disclaimer banner
 * and the `ndjson_ended` stream terminator are present but are not
 * part of the contract, and colour codes are stripped.
 */

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const REPO_ROOT = resolve(__dirname, '../..');

/** The compiled dispatcher, the same artifact the `lc` bin runs. */
export const CLI_ENTRY = join(REPO_ROOT, 'dist/cli/index.js');

const KEYCHAIN_PRELOAD = join(REPO_ROOT, 'tests/helpers/cli-keychain-preload.mjs');
const TSC = join(REPO_ROOT, 'node_modules/typescript/bin/tsc');

/** The env var the contract suite passes to `--key env:...`; the value never leaves the temp HOME. */
export const PROVIDER_KEY_ENV = 'CONTRACT_OPENAI_KEY';
export const PROVIDER_KEY = 'sk-contract-openai-key-1234';

export interface CliResult {
  /** The process exit code, or -1 when the process died without one. */
  status: number;
  stdout: string;
  stderr: string;
  /** The argv the process ran with, for failure messages. */
  args: string[];
}

/** Build `dist/` when the dispatcher is missing or older than any source file. */
export function ensureCompiledCli(): void {
  const stale =
    !existsSync(CLI_ENTRY) || newestMtime(join(REPO_ROOT, 'src')) > statSync(CLI_ENTRY).mtimeMs;
  if (stale) {
    execFileSync(process.execPath, [TSC], { cwd: REPO_ROOT, stdio: 'inherit' });
  }
}

function newestMtime(dir: string): number {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    newest = Math.max(newest, entry.isDirectory() ? newestMtime(full) : statSync(full).mtimeMs);
  }
  return newest;
}

/** A fresh HOME for one contract suite. */
export function makeTempHome(prefix = 'lc-contract-home-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export interface RunCliOptions {
  /** The temporary HOME the process must use. */
  home: string;
  /** Extra environment for the process. Provider credentials inherited from the test runner are always removed. */
  env?: Record<string, string | undefined>;
  /** Text piped to stdin, used by commands that read a secret. */
  input?: string;
  /** Kill the process after this many milliseconds (default 60s). */
  timeoutMs?: number;
}

/**
 * Run the compiled CLI in `options.home`. `--import` needs Node >= 18.19; CI runs 22/24.
 */
export async function runCli(args: string[], options: RunCliOptions): Promise<CliResult> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: options.home,
    LC_CONTRACT_KEYCHAIN_FILE: join(options.home, 'keychain.json'),
    NO_COLOR: '1',
  };
  delete env.FORCE_COLOR;
  // A real credential or interpreter override in the runner's environment must not change a result.
  for (const name of Object.keys(env)) {
    if (/^(OPENAI|ANTHROPIC|LITELLM|GEMINI|MISTRAL)_/.test(name) || name.startsWith('LC_CONFIG_'))
      delete env[name];
  }
  Object.assign(env, options.env ?? {});

  const timeoutMs = options.timeoutMs ?? 60_000;
  return new Promise<CliResult>((resolveRun, rejectRun) => {
    const child = spawn(
      process.execPath,
      ['--import', pathToFileURL(KEYCHAIN_PRELOAD).href, CLI_ENTRY, ...args],
      {
        cwd: REPO_ROOT,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout!.setEncoding('utf8');
    child.stderr!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => (stdout += chunk));
    child.stderr!.on('data', (chunk: string) => (stderr += chunk));
    child.stdin!.end(options.input ?? '');

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectRun(
        new Error(
          `lc ${args.join(' ')} did not finish within ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        ),
      );
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      rejectRun(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveRun({ status: code ?? -1, stdout, stderr, args });
    });
  });
}

// ─── Output extraction ───────────────────────────────────────────────────────

// eslint-disable-next-line no-control-regex -- strip the ANSI colour codes the CLI always emits
const ANSI = /\u001b\[[0-9;]*m/g;
/** NDJSON events are single-column-zero lines that start with `{"timestamp":`. */
const NDJSON_LINE = /^\{"timestamp":/;

export function stripAnsi(text: string): string {
  return text.replace(ANSI, '');
}

/** Stdout with NDJSON event lines removed and colour stripped: what a human sees. */
export function humanStdout(result: CliResult): string {
  return stripAnsi(
    result.stdout
      .split('\n')
      .filter((line) => !NDJSON_LINE.test(line))
      .join('\n'),
  );
}

/** Stderr, with colour stripped. */
export function stderrText(result: CliResult): string {
  return stripAnsi(result.stderr);
}

export interface NdjsonEvent {
  timestamp: string;
  type: string;
  is_ai_generated: boolean;
  payload: Record<string, unknown>;
}

/** Every NDJSON event on stdout, in order. */
export function ndjsonEvents(result: CliResult): NdjsonEvent[] {
  const events: NdjsonEvent[] = [];
  for (const line of result.stdout.split('\n')) {
    if (NDJSON_LINE.test(line)) events.push(JSON.parse(line) as NdjsonEvent);
  }
  return events;
}

/**
 * Product events: the disclaimer banner and the
 * `ndjson_ended` stream terminator are not part of the per-command contract.
 */
export function productEvents(result: CliResult): NdjsonEvent[] {
  return ndjsonEvents(result).filter(
    (event) => event.type !== 'disclaimer_shown' && event.type !== 'ndjson_ended',
  );
}

/**
 * The last machine JSON document printed by a command: the final run of lines that starts
 * with a column-zero `{`/`[` and parses as one document. NDJSON event lines and human
 * lines before or after the document are ignored.
 */
export function jsonPayload<T = any>(result: CliResult): T {
  const lines = result.stdout.split('\n');
  for (let start = lines.length - 1; start >= 0; start -= 1) {
    if (!/^[[{]/.test(lines[start]) || NDJSON_LINE.test(lines[start])) continue;
    let text = '';
    for (let end = start; end < lines.length; end += 1) {
      text += (text ? '\n' : '') + lines[end];
      try {
        return JSON.parse(text) as T;
      } catch {
        // Not a complete document yet; extend the slice.
      }
    }
  }
  throw new Error(`No JSON document on stdout of lc ${result.args.join(' ')}:\n${result.stdout}`);
}

/** The first `Run created: <id> ...` id a `runs create` printed. */
export function createdRunId(result: CliResult): string {
  const match = humanStdout(result).match(/^Run created: (run-\S+) /m);
  if (!match)
    throw new Error(
      `No "Run created:" line on stdout of lc ${result.args.join(' ')}:\n${result.stdout}`,
    );
  return match[1];
}
