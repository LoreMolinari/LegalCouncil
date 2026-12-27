import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { buildSync } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { reserveStrictV2ResumeCap } from '../../src/db/strict-v2-reservation.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

function erroredRoot(db: Database.Database): void {
  db.prepare(
    "UPDATE runs SET status = 'errored', completed_at = 'before', error_message = 'failure' WHERE id = 'root'",
  ).run();
}

function startWorker(script: string, path: string, rootId: string, ready: string, start: string) {
  const child = spawn(process.execPath, [script, path, rootId, ready, start], {
    env: { ...process.env, NODE_PATH: resolve('node_modules') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const result = new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolveResult, reject) => {
      child.on('error', reject);
      child.on('close', (code) => resolveResult({ code, stdout, stderr }));
    },
  );
  return { child, result };
}

async function waitReady(path: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 10000;
  while (!existsSync(path)) {
    if (child.exitCode !== null || child.signalCode !== null || Date.now() > deadline)
      throw new Error('reservation worker did not reach barrier');
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
}

describe('strict v2 resume reservation primitive', () => {
  it('reserves the full approved cap and rolls back with later admission writes', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      erroredRoot(db);
      expect(() => reserveStrictV2ResumeCap(db, 'root', 2, 5)).toThrow(/strict immediate/);
      expect(() =>
        strictV2Write(db, () => {
          expect(reserveStrictV2ResumeCap(db, 'root', 2, 5)).toEqual({
            budgetUsd: 5,
            reservedUsd: 0,
            addedUsd: 2,
          });
          expect(sumRunningCaps(db)).toBe(2);
          throw new Error('injected later admission failure');
        }),
      ).toThrow(/injected later admission failure/);
      expect(
        db.prepare("SELECT status, completed_at, error_message FROM runs WHERE id = 'root'").get(),
      ).toEqual({ status: 'errored', completed_at: 'before', error_message: 'failure' });
      expect(sumRunningCaps(db)).toBe(0);
      strictV2Write(db, () => reserveStrictV2ResumeCap(db, 'root', 2, 5));
      expect(sumRunningCaps(db)).toBe(2);
      expect(() => strictV2Write(db, () => reserveStrictV2ResumeCap(db, 'root', 2, 5))).toThrow(
        /root conflict/,
      );
    } finally {
      db.close();
    }
  });

  it('rejects mismatched caps, invalid existing reservations and insufficient full-cap budget', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      erroredRoot(db);
      const reserve = (cap: number, budget: number) =>
        strictV2Write(db, () => reserveStrictV2ResumeCap(db, 'root', cap, budget));
      expect(() => reserve(1, 5)).toThrow(/root conflict/);
      expect(() => reserve(2, 1.99)).toThrow(/budget exceeded/);
      expect(() => reserve(2, Number.NaN)).toThrow(/Invalid/);
      db.prepare("UPDATE runs SET cost_cap_usd = 3 WHERE id = 'root'").run();
      expect(() => reserve(2, 5)).toThrow(/root conflict/);
      db.prepare("UPDATE runs SET cost_cap_usd = 2 WHERE id = 'root'").run();
      db.exec(
        "INSERT INTO runs (id, case_id, status, cost_cap_usd) VALUES ('other', 'case', 'running', -1)",
      );
      expect(() => reserve(2, 5)).toThrow(/Invalid running root reservation/);
      db.prepare("UPDATE runs SET cost_cap_usd = 0 WHERE id = 'other'").run();
      expect(() => reserve(2, 1.99)).toThrow(/budget exceeded/);
      db.prepare("UPDATE runs SET cost_cap_usd = 3 WHERE id = 'other'").run();
      expect(reserve(2, 5)).toEqual({ budgetUsd: 5, reservedUsd: 3, addedUsd: 2 });
      expect(sumRunningCaps(db)).toBe(5);
    } finally {
      db.close();
    }
  });

  it('serializes competing file-backed processes against the same budget', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-v2-reservation-'));
    const path = join(directory, 'test.sqlite');
    const { db, input } = strictV2InitialFixture(path);
    let reopened: Database.Database | undefined;
    const workers: ReturnType<typeof startWorker>[] = [];
    try {
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      erroredRoot(db);
      db.exec(
        "INSERT INTO runs (id, case_id, status, cost_cap_usd) VALUES ('other', 'case', 'errored', 2)",
      );
      db.prepare(
        `INSERT INTO strict_v2_roots (root_id, protocol_version, engine_revision, launch_origin,
         snapshot_bytes, snapshot_sha256, full_cap, root_revision, active_generation)
         SELECT 'other', protocol_version, engine_revision, launch_origin, snapshot_bytes,
         snapshot_sha256, full_cap, 0, NULL FROM strict_v2_roots WHERE root_id = 'root'`,
      ).run();
      db.close();
      const script = join(directory, 'worker.cjs');
      buildSync({
        entryPoints: [resolve('tests/integration/strict-v2-reservation-worker.mjs')],
        bundle: true,
        platform: 'node',
        format: 'cjs',
        packages: 'external',
        outfile: script,
      });
      const start = join(directory, 'start');
      const ready = [join(directory, 'ready-1'), join(directory, 'ready-2')];
      workers.push(
        startWorker(script, path, 'root', ready[0], start),
        startWorker(script, path, 'other', ready[1], start),
      );
      await Promise.all(workers.map((worker, index) => waitReady(ready[index], worker.child)));
      writeFileSync(start, 'go');
      const results = await Promise.all(workers.map((worker) => worker.result));
      expect(results.map((result) => result.code).sort()).toEqual([0, 1]);
      expect(results.find((result) => result.code === 1)?.stderr).toContain(
        'Global budget exceeded',
      );
      expect(JSON.parse(results.find((result) => result.code === 0)!.stdout)).toMatchObject({
        reservedUsd: 0,
        addedUsd: 2,
      });
      reopened = new Database(path);
      prepareStrictV2Writer(reopened);
      expect(sumRunningCaps(reopened)).toBe(2);
      expect(reopened.pragma('integrity_check', { simple: true })).toBe('ok');
    } finally {
      for (const worker of workers) if (worker.child.exitCode === null) worker.child.kill();
      reopened?.close();
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
