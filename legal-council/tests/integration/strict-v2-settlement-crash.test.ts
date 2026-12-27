import Database from 'better-sqlite3';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import { readVerifiedStrictV2FinalSettlement } from '../../src/db/strict-v2-final-settlement.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { verifyStrictV2FinalSettlement } from '../../src/engine/strict-validator-v2-settlement.js';

const workerPath = fileURLToPath(
  new URL('./strict-v2-settlement-crash-worker.ts', import.meta.url),
);
const viteNodePath = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const generations = { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory };

describe('experimental offline settlement crash atomicity', () => {
  let directory: string;
  let path: string;
  let db: Database.Database | undefined;
  let worker: ChildProcessWithoutNullStreams | undefined;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'strict-settlement-crash-'));
    path = join(directory, 'history.sqlite');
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

  function fixture(terminal: boolean): number {
    const owner = spawnSync(
      process.execPath,
      [viteNodePath, workerPath, path, terminal ? 'fixture-terminal' : 'fixture-interruption'],
      { encoding: 'utf8' },
    );
    if (owner.status !== 0 || !owner.pid)
      throw new Error(`Could not create exited owner: ${owner.stderr}`);
    db = new Database(path);
    prepareStrictV2Writer(db);
    return owner.pid;
  }

  async function killAt(mode: string, pid: number): Promise<void> {
    db!.close();
    db = undefined;
    worker = spawn(process.execPath, [viteNodePath, workerPath, path, mode, String(pid)], {
      stdio: 'pipe',
    });
    const child = worker;
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve({ code, signal }));
      },
    );
    const ready = new Promise<string>((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`Settlement worker timed out: ${stdout} ${stderr}`));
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
          reject(new Error(`Settlement worker exited ${code}/${signal}: ${stderr}`));
        }
      });
    });
    void exited.catch(() => {});
    expect(await ready).toBe(mode);
    expect(child.kill('SIGKILL')).toBe(true);
    expect(await exited).toEqual({ code: null, signal: 'SIGKILL' });
    worker = undefined;
    db = new Database(path);
    prepareStrictV2Writer(db);
  }

  function assertIntegrity(): void {
    expect(db!.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(db!.pragma('foreign_key_check')).toEqual([]);
  }

  it.each(['receipt', 'child', 'root'])(
    'rolls back terminal settlement killed after %s publication',
    async (mode) => {
      const pid = fixture(true);
      await killAt(mode, pid);
      expect(sumRunningCaps(db!)).toBe(2);
      expect(db!.prepare('SELECT id, status FROM runs ORDER BY id').all()).toEqual([
        { id: 'child', status: 'running' },
        { id: 'root', status: 'running' },
      ]);
      expect(db!.prepare('SELECT * FROM strict_v2_final_settlements').all()).toEqual([]);
      assertIntegrity();
    },
  );

  it.each(['revision', 'journal', 'operation', 'root'])(
    'rolls back interruption settlement killed after %s publication',
    async (mode) => {
      const pid = fixture(false);
      await killAt(mode, pid);
      expect(sumRunningCaps(db!)).toBe(2);
      expect(db!.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe(
        'running',
      );
      expect(
        db!
          .prepare('SELECT operation_type FROM strict_v2_journal ORDER BY root_revision')
          .pluck()
          .all(),
      ).toEqual(['launch', 'drain']);
      expect(db!.prepare('SELECT COUNT(*) FROM strict_v2_operation_receipts').pluck().get()).toBe(
        2,
      );
      expect(db!.prepare('SELECT root_revision FROM strict_v2_roots').pluck().get()).toBe(2);
      assertIntegrity();
    },
  );

  it('retains a committed terminal settlement after process death', async () => {
    const pid = fixture(true);
    await killAt('committed', pid);
    expect(sumRunningCaps(db!)).toBe(0);
    expect(db!.prepare('SELECT id, status FROM runs ORDER BY id').all()).toEqual([
      { id: 'child', status: 'stopped' },
      { id: 'root', status: 'stopped' },
    ]);
    expect(
      readVerifiedStrictV2FinalSettlement(db!, 'root', generations, verifyStrictV2FinalSettlement),
    ).toMatchObject({ rootId: 'root', status: 'stopped', workerPid: pid });
    assertIntegrity();
  });

  it('retains a committed interruption after process death', async () => {
    const pid = fixture(false);
    await killAt('committed', pid);
    expect(sumRunningCaps(db!)).toBe(0);
    expect(db!.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('errored');
    expect(
      db!
        .prepare('SELECT operation_type FROM strict_v2_journal ORDER BY root_revision')
        .pluck()
        .all(),
    ).toEqual(['launch', 'drain', 'error']);
    expect(db!.prepare('SELECT COUNT(*) FROM strict_v2_operation_receipts').pluck().get()).toBe(3);
    expect(db!.prepare('SELECT root_revision FROM strict_v2_roots').pluck().get()).toBe(3);
    assertIntegrity();
  });
});
