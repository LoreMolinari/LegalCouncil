import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { buildSync } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../../src/db/migrations.js';
import { listOrphanCandidates, markOrphaned } from '../../src/db/run-recovery.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import { recoverOrphanedRuns } from '../../src/services/run-recovery.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';

interface Running {
  child: ChildProcess;
  result: Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>;
}
function start(script: string, args: string[]): Running {
  const child = spawn(process.execPath, [script, ...args], {
    env: { ...process.env, NODE_PATH: resolve('node_modules') },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr!.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const result = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    stderr: string;
  }>((done, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => done({ code, signal, stderr }));
  });
  return { child, result };
}
async function waitFile(path: string, running: Running): Promise<void> {
  const deadline = Date.now() + 8000;
  while (!existsSync(path)) {
    if (running.child.exitCode !== null || running.child.signalCode !== null)
      throw new Error(`process exited before barrier: ${JSON.stringify(await running.result)}`);
    if (Date.now() > deadline) throw new Error('process did not reach barrier');
    await new Promise((done) => setTimeout(done, 10));
  }
}
function stop(running: Running | undefined): void {
  if (running && running.child.exitCode === null && running.child.signalCode === null)
    running.child.kill('SIGKILL');
}

describe('file-backed legacy isolation across processes', () => {
  it.each(['commit', 'crash'] as const)(
    'serializes a legacy write behind a synthetic v2 transaction: %s',
    async (ending) => {
      const dir = mkdtempSync(join(tmpdir(), 'lc-v2-isolation-process-'));
      const path = join(dir, 'test.sqlite');
      const script = join(dir, 'worker.cjs');
      const ready = join(dir, 'ready');
      const release = join(dir, 'release');
      let claim: Running | undefined;
      let legacy: Running | undefined;
      let db: Database.Database | undefined;
      try {
        db = new Database(path);
        db.pragma('foreign_keys = ON');
        db.pragma('journal_mode = WAL');
        applyMigrations(db);
        db.exec(`INSERT INTO cases (id, procedure_type, role, proceeding_start_date)
          VALUES ('case', 'civil', 'attore', '2025-01-01');
          INSERT INTO runs (id, case_id, status, owner_pid, heartbeat_at, cost_cap_usd)
          VALUES ('root', 'case', 'running', NULL, 'old', 10)`);
        buildSync({
          entryPoints: [resolve('tests/db/strict-isolation-process.ts')],
          outfile: script,
          bundle: true,
          platform: 'node',
          format: 'cjs',
          external: ['better-sqlite3'],
          logLevel: 'silent',
        });
        claim = start(script, ['claim', path, ready, release]);
        await waitFile(ready, claim);
        legacy = start(script, ['legacy', path, `${ready}.legacy`, release]);
        await waitFile(`${ready}.legacy`, legacy);
        await new Promise((done) => setTimeout(done, 150));
        expect(legacy.child.exitCode).toBeNull();
        if (ending === 'commit') {
          writeFileSync(release, 'commit');
          await waitFile(`${ready}.committed`, claim);
          const result = await legacy.result;
          expect(result.code).toBe(1);
          expect(result.stderr).toMatch(/Legacy write refused/);
          expect(db.prepare('SELECT owner_pid FROM runs WHERE id = ?').pluck().get('root')).toBe(
            claim.child.pid,
          );
          expect(recoverOrphanedRuns(db, new LaunchRegistry())).toBe(0);
          expect(sumRunningCaps(db)).toBe(10);
          const candidate = listOrphanCandidates(db)[0];
          stop(claim);
          expect((await claim.result).signal).toBe('SIGKILL');
          // Even real child death does not authenticate these synthetic v2 rows.
          expect(markOrphaned(db, candidate, 'interrupted')).toBe(false);
          expect(recoverOrphanedRuns(db, new LaunchRegistry())).toBe(0);
          expect(sumRunningCaps(db)).toBe(10);
          expect(
            db.prepare('SELECT heartbeat_at, status FROM runs WHERE id = ?').get('root'),
          ).toEqual({ heartbeat_at: 'old', status: 'running' });
        } else {
          stop(claim);
          expect((await claim.result).signal).toBe('SIGKILL');
          const result = await legacy.result;
          expect(result.code, result.stderr).toBe(0);
          expect(db.prepare('SELECT count(*) FROM strict_v2_roots').pluck().get()).toBe(0);
          expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(0);
          expect(db.prepare('SELECT heartbeat_at FROM runs WHERE id = ?').pluck().get('root')).toBe(
            'legacy-write',
          );
          expect(sumRunningCaps(db)).toBe(10);
        }
      } finally {
        stop(claim);
        stop(legacy);
        if (claim) await claim.result;
        if (legacy) await legacy.result;
        db?.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    25000,
  );
});
