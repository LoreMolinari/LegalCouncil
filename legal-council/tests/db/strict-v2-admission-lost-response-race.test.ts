import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from './strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const crashWorker = fileURLToPath(
  new URL('./strict-v2-admission-crash-worker.ts', import.meta.url),
);
const retryWorker = fileURLToPath(new URL('./strict-v2-admission-worker.ts', import.meta.url));
const compatibility = {
  engineRevision: 'strict-worker-v1',
  pricingVersion: 'token-v1',
  credentialScope: 'account:1',
} as const;

function startWorker(script: string, args: string[]) {
  const child = spawn(process.execPath, [viteNode, script, ...args], { stdio: 'pipe' });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const result = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    },
  );
  return { child, result, output: () => ({ stdout, stderr }) };
}

async function waitFor(predicate: () => boolean, worker: ReturnType<typeof startWorker>) {
  const deadline = Date.now() + 15000;
  while (!predicate()) {
    if (worker.child.exitCode !== null || worker.child.signalCode !== null || Date.now() > deadline)
      throw new Error(`Worker did not reach barrier: ${JSON.stringify(worker.output())}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('experimental admission lost-response retry race', () => {
  it('replays only identical terms after the committed owner dies without responding', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-admission-lost-response-'));
    const path = join(directory, 'history.sqlite');
    const start = join(directory, 'start');
    const ready = [join(directory, 'ready-exact'), join(directory, 'ready-conflict')];
    const workers: ReturnType<typeof startWorker>[] = [];
    let db: Database.Database | undefined;
    try {
      const fixture = strictV2InitialFixture(path);
      db = fixture.db;
      publishAcceptedActorHistory(db, fixture.input);
      setAppState(db, 'config.global_budget_usd', '10');
      const token = previewStrictV2(
        db,
        'root',
        compatibility,
        validateStrictV2History,
        readStrictV2AdmissionBudget,
      ).previewToken;
      const priorRevision = Number(
        db
          .prepare("SELECT root_revision FROM strict_v2_roots WHERE root_id = 'root'")
          .pluck()
          .get(),
      );
      db.close();
      db = undefined;

      const original = startWorker(crashWorker, [path, 'committed', token]);
      workers.push(original);
      await waitFor(() => original.output().stdout.includes('committed\n'), original);
      expect(original.child.kill('SIGKILL')).toBe(true);
      expect(await original.result).toEqual({ code: null, signal: 'SIGKILL' });
      expect(original.output().stdout).toBe('committed\n');

      workers.push(
        startWorker(retryWorker, [path, start, ready[0], 'request', '2', token, 'experimental']),
        startWorker(retryWorker, [path, start, ready[1], 'request', '1', token, 'experimental']),
      );
      await Promise.all(
        workers.slice(1).map((worker, index) => waitFor(() => existsSync(ready[index]), worker)),
      );
      writeFileSync(start, 'go');
      const [exactExit, conflictExit] = await Promise.all(
        workers.slice(1).map((worker) => worker.result),
      );
      expect(exactExit, workers[1].output().stderr).toEqual({ code: 0, signal: null });
      expect(conflictExit).toEqual({ code: 1, signal: null });
      expect(workers[2].output().stderr).toMatch(/approval conflict/);
      expect(workers[2].output().stdout).toBe('');
      const replay = JSON.parse(workers[1].output().stdout);
      expect(replay).toMatchObject({
        replayed: true,
        receipt: { decision: 'accepted', code: 'accepted', generation: 2 },
      });

      db = new Database(path);
      prepareStrictV2Writer(db);
      const receiptBytes = db
        .prepare(
          "SELECT receipt_bytes FROM strict_v2_resume_decisions WHERE root_id = 'root' AND request_id = 'request'",
        )
        .pluck()
        .get();
      expect(Buffer.isBuffer(receiptBytes)).toBe(true);
      expect(replay.receipt).toEqual(JSON.parse((receiptBytes as Buffer).toString()));
      expect(db.prepare('SELECT COUNT(*) FROM strict_v2_resume_decisions').pluck().get()).toBe(1);
      expect(
        db
          .prepare(
            "SELECT active_generation, root_revision FROM strict_v2_roots WHERE root_id = 'root'",
          )
          .get(),
      ).toEqual({
        active_generation: 2,
        root_revision: priorRevision + 1,
      });
      expect(
        db
          .prepare(
            "SELECT generation, state, worker_pid FROM strict_v2_attempts WHERE root_id = 'root' ORDER BY generation",
          )
          .all(),
      ).toEqual([
        expect.objectContaining({ generation: 1, state: 'drained' }),
        { generation: 2, state: 'active', worker_pid: original.child.pid },
      ]);
      expect(
        db
          .prepare("SELECT operation_id FROM strict_v2_journal WHERE operation_type = 'resume'")
          .pluck()
          .all(),
      ).toEqual(['crash-resume']);
      expect(
        db
          .prepare("SELECT operation_id FROM strict_v2_operation_receipts WHERE kind = 'resume'")
          .pluck()
          .all(),
      ).toEqual(['crash-resume']);
      expect(sumRunningCaps(db)).toBe(2);
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      for (const { child } of workers)
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await Promise.allSettled(workers.map(({ result }) => result));
      if (db?.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30000);
});
