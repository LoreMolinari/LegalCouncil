import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { lookupStrictV2Admission } from '../../src/db/strict-v2-admission.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from './strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const viteNodePath = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const workerPath = fileURLToPath(new URL('./strict-v2-admission-worker.ts', import.meta.url));
const compatibility = {
  engineRevision: 'strict-worker-v1',
  pricingVersion: 'token-v1',
  credentialScope: 'account:1',
} as const;

function startWorker(path: string, start: string, ready: string, requestId: string, token: string) {
  const child = spawn(
    process.execPath,
    [viteNodePath, workerPath, path, start, ready, requestId, '2', token, 'experimental'],
    { stdio: 'pipe', env: process.env },
  );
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

async function waitReady(path: string, worker: ReturnType<typeof startWorker>) {
  const deadline = Date.now() + 7000;
  while (!existsSync(path)) {
    if (worker.child.exitCode !== null || worker.child.signalCode !== null || Date.now() > deadline)
      throw new Error(`Admission worker did not reach barrier: ${JSON.stringify(worker.output())}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('experimental accepted admission races', () => {
  it.each(['same', 'different'] as const)(
    'serializes competing %s request IDs against one eligible root',
    async (requestIds) => {
      const directory = mkdtempSync(join(tmpdir(), 'strict-v2-accepted-race-'));
      const path = join(directory, 'history.sqlite');
      const start = join(directory, 'start');
      const ready = [join(directory, 'ready-first'), join(directory, 'ready-second')];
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

        workers.push(
          startWorker(path, start, ready[0], 'request-first', token),
          startWorker(
            path,
            start,
            ready[1],
            requestIds === 'same' ? 'request-first' : 'request-second',
            token,
          ),
        );
        await Promise.all(workers.map((worker, index) => waitReady(ready[index], worker)));
        writeFileSync(start, 'go');
        const exits = await Promise.all(workers.map((worker) => worker.result));
        for (const [index, exit] of exits.entries())
          expect(exit, workers[index].output().stderr).toEqual({ code: 0, signal: null });
        const results = workers.map((worker) => JSON.parse(worker.output().stdout));
        const accepted = results.filter((result) => result.receipt.decision === 'accepted');
        expect(accepted).toHaveLength(requestIds === 'same' ? 2 : 1);
        expect(accepted[0]).toMatchObject({
          receipt: { code: 'accepted', generation: 2 },
        });
        if (requestIds === 'same') {
          expect(results.map((result) => result.replayed).sort()).toEqual([false, true]);
          expect(results[0].receipt).toEqual(results[1].receipt);
        } else {
          expect(results.every((result) => result.replayed === false)).toBe(true);
          expect(results.find((result) => result.receipt.decision === 'rejected')).toMatchObject({
            receipt: { code: 'stale_preview', generation: null },
          });
        }

        db = new Database(path);
        prepareStrictV2Writer(db);
        expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(db.pragma('foreign_key_check')).toEqual([]);
        expect(sumRunningCaps(db)).toBe(2);
        expect(db.prepare("SELECT status, cost_cap_usd FROM runs WHERE id = 'root'").get()).toEqual(
          {
            status: 'running',
            cost_cap_usd: 2,
          },
        );
        expect(
          db
            .prepare(
              "SELECT active_generation, root_revision FROM strict_v2_roots WHERE root_id = 'root'",
            )
            .get(),
        ).toEqual({ active_generation: 2, root_revision: priorRevision + 1 });
        expect(
          db
            .prepare(
              "SELECT generation, state FROM strict_v2_attempts WHERE root_id = 'root' ORDER BY generation",
            )
            .all(),
        ).toEqual([
          { generation: 1, state: 'drained' },
          { generation: 2, state: 'active' },
        ]);
        const winner = accepted[0].receipt.approval.requestId;
        expect(
          db
            .prepare("SELECT operation_id FROM strict_v2_journal WHERE operation_type = 'resume'")
            .pluck()
            .all(),
        ).toEqual([`resume-${winner}`]);
        expect(
          db
            .prepare("SELECT operation_id FROM strict_v2_operation_receipts WHERE kind = 'resume'")
            .pluck()
            .all(),
        ).toEqual([`resume-${winner}`]);
        expect(db.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get()).toBe(
          requestIds === 'same' ? 1 : 2,
        );
        expect(() => lookupStrictV2Admission(db!, 'root', winner)).toThrow(/provenance/);
      } finally {
        for (const { child } of workers)
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await Promise.allSettled(workers.map(({ result }) => result));
        if (db?.open) db.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    30000,
  );
});
