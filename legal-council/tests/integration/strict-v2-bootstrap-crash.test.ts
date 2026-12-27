import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sumRunningCaps } from '../../src/db/runs.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';

const workerPath = fileURLToPath(new URL('./strict-v2-bootstrap-crash-worker.ts', import.meta.url));
const viteNodePath = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const tables = [
  'strict_v2_roots',
  'strict_v2_attempts',
  'strict_v2_checkpoints',
  'strict_v2_journal',
  'strict_v2_operation_receipts',
];

describe('experimental validated bootstrap crash atomicity', () => {
  let directory: string;
  let path: string;
  let worker: ChildProcessWithoutNullStreams | undefined;
  let db: Database.Database | undefined;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'strict-bootstrap-crash-'));
    path = join(directory, 'history.sqlite');
    const fixture = spawnSync(process.execPath, [viteNodePath, workerPath, path, 'fixture'], {
      encoding: 'utf8',
      timeout: 15000,
    });
    if (fixture.status !== 0) throw new Error(`Fixture failed: ${fixture.stderr}`);
  });

  afterEach(async () => {
    if (worker && worker.exitCode === null && worker.signalCode === null) {
      const exited = new Promise<void>((resolve) => worker!.once('exit', () => resolve()));
      worker.kill('SIGKILL');
      await exited;
    }
    db?.close();
    rmSync(directory, { recursive: true, force: true });
  });

  async function killAt(mode: string): Promise<number> {
    worker = spawn(process.execPath, [viteNodePath, workerPath, path, mode], { stdio: 'pipe' });
    const child = worker;
    const pid = child.pid;
    if (!pid) throw new Error('Bootstrap worker has no PID');
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve({ code, signal }));
      },
    );
    void exited.catch(() => {});
    const ready = new Promise<string>((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`Bootstrap worker timed out: ${stdout} ${stderr}`));
      }, 15000);
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
        const end = stdout.indexOf('\n');
        if (end >= 0) {
          clearTimeout(timer);
          resolve(stdout.slice(0, end));
        }
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('exit', (code, signal) => {
        if (!stdout.includes('\n')) {
          clearTimeout(timer);
          reject(new Error(`Bootstrap worker exited ${code}/${signal}: ${stderr}`));
        }
      });
    });
    expect(await ready).toBe(mode);
    expect(child.kill('SIGKILL')).toBe(true);
    expect(await exited).toEqual({ code: null, signal: 'SIGKILL' });
    worker = undefined;
    db = new Database(path, { fileMustExist: true });
    prepareStrictV2Writer(db);
    return pid;
  }

  function assertIntegrity(): void {
    expect(db!.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(db!.pragma('foreign_key_check')).toEqual([]);
  }

  it.each(['reservation', 'child', 'root', 'attempt', 'checkpoint', 'journal', 'receipt'])(
    'rolls back reservation and all evidence when killed after %s',
    async (mode) => {
      await killAt(mode);
      expect(sumRunningCaps(db!)).toBe(0);
      expect(
        db!.prepare('SELECT id, status, owner_pid, heartbeat_at, parent_run_id FROM runs').all(),
      ).toEqual([
        { id: 'root', status: 'pending', owner_pid: null, heartbeat_at: null, parent_run_id: null },
      ]);
      expect(
        tables.map((table) => db!.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get()),
      ).toEqual([0, 0, 0, 0, 0]);
      assertIntegrity();
    },
    30000,
  );

  it('retains the complete reservation and initial evidence after a post-commit kill', async () => {
    const pid = await killAt('committed');
    expect(sumRunningCaps(db!)).toBe(2);
    expect(
      db!.prepare('SELECT id, status, owner_pid, parent_run_id FROM runs ORDER BY id').all(),
    ).toEqual([
      { id: 'root', status: 'running', owner_pid: pid, parent_run_id: null },
      { id: 'root-1', status: 'running', owner_pid: null, parent_run_id: 'root' },
    ]);
    expect(
      tables.map((table) => db!.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get()),
    ).toEqual([1, 1, 1, 1, 1]);
    expect(
      db!
        .prepare(
          'SELECT generation, worker_pid, process_identity, handshake_nonce_id, state FROM strict_v2_attempts',
        )
        .get(),
    ).toEqual({
      generation: 1,
      worker_pid: pid,
      process_identity: 'bootstrap-owner',
      handshake_nonce_id: 'bootstrap-nonce',
      state: 'active',
    });
    expect(db!.prepare('SELECT operation_type FROM strict_v2_journal').pluck().get()).toBe(
      'launch',
    );
    expect(db!.prepare('SELECT kind FROM strict_v2_operation_receipts').pluck().get()).toBe(
      'launch',
    );
    assertIntegrity();
  }, 30000);
});
