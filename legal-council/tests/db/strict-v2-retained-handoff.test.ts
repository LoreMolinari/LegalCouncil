import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { sumRunningCaps } from '../../src/db/runs.js';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { save } from '../../src/engine/strict-worker-state.js';
import {
  adaptVerifiedStrictV2GenerationHistory,
  createStrictV2WorkerStore,
} from '../../src/services/strict-v2-experimental.js';
import { runStrictV2WithLifecycleDrain } from '../../src/services/strict-v2-lifecycle-drain.js';
import { strictV2InitialFixture } from './strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const workerPath = fileURLToPath(
  new URL('./strict-v2-retained-handoff-worker.ts', import.meta.url),
);
const viteNodePath = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const compatibility = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: '',
};
const generations = {
  replay: replayStrictV2Generations,
  verify: verifyStrictV2GenerationHistory,
};

async function fixture(path: string) {
  const { db, input } = strictV2InitialFixture(path);
  try {
    Object.assign(input.snapshot.run.provider, {
      provider: 'mock',
      baseUrl: '',
      model: 'mock',
      credentialScope: '',
    });
    input.snapshot.pricing.inputUsdPerMillion = 0;
    input.snapshot.pricing.outputUsdPerMillion = 0;
    input.snapshot.run.pricing = { ...input.snapshot.pricing };
    input.snapshot.run.procedure.phases[0].turns.push({ actor: 'a', act: 'reply', when: 'true' });
    const machine = createMachineState(
      input.snapshot.run.procedure,
      input.snapshot.run.root.profile,
      [],
    );
    machine.status = 'running';
    input.checkpoints[0].machine = save(machine, 0);
    strictV2Write(db, () => createStrictV2InitialHistory(db, input));
    const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
    const store = createStrictV2WorkerStore(
      {
        db,
        generation: 1,
        processIdentity: owner.processIdentity,
        handshakeNonceId: owner.handshakeId,
      },
      compatibility,
      owner,
    );
    expect(
      await runStrictV2WithLifecycleDrain(db, {
        ...store,
        owner,
        lease: { rootId: 'root', epoch: 1 },
        trusted: {
          validate: () => {
            adaptVerifiedStrictV2GenerationHistory(db, 'root', compatibility);
            return true;
          },
        },
        interruptAfterCheckpoint: (checkpoint) => checkpoint.machine.turnsTaken === 1,
      }),
    ).toEqual({ status: 'interrupted', reason: 'Interrupted at clean boundary' });
    expect(db.prepare("SELECT status, cost_cap_usd FROM runs WHERE id = 'root'").get()).toEqual({
      status: 'running',
      cost_cap_usd: 2,
    });
    expect(db.prepare('SELECT generation, state FROM strict_v2_attempts').all()).toEqual([
      { generation: 1, state: 'drained' },
    ]);
    expect(sumRunningCaps(db)).toBe(2);
    return previewStrictV2(
      db,
      'root',
      compatibility,
      validateStrictV2History,
      readStrictV2AdmissionBudget,
    ).previewToken;
  } finally {
    db.close();
  }
}

function snapshot(db: Database.Database) {
  return {
    runs: db.prepare('SELECT * FROM runs ORDER BY id').all(),
    roots: db.prepare('SELECT * FROM strict_v2_roots ORDER BY root_id').all(),
    attempts: db.prepare('SELECT * FROM strict_v2_attempts ORDER BY generation').all(),
    journal: db.prepare('SELECT * FROM strict_v2_journal ORDER BY root_revision').all(),
    operations: db
      .prepare('SELECT * FROM strict_v2_operation_receipts ORDER BY operation_id')
      .all(),
    decisions: db.prepare('SELECT * FROM strict_v2_resume_decisions ORDER BY request_id').all(),
    checkpoints: db.prepare('SELECT * FROM strict_v2_checkpoints ORDER BY child_id').all(),
    calls: db.prepare('SELECT * FROM strict_v2_call_receipts ORDER BY call_id, phase').all(),
    costs: db.prepare('SELECT * FROM cost_events ORDER BY id').all(),
    transcripts: db.prepare('SELECT * FROM transcripts ORDER BY id').all(),
  };
}

function startWorker(
  path: string,
  start: string,
  ready: string,
  request: string,
  token: string,
  budget: number,
  mode = '',
) {
  const child = spawn(
    process.execPath,
    [viteNodePath, workerPath, path, start, ready, request, token, String(budget), mode],
    {
      stdio: 'pipe',
    },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const result = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
  }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, result, output: () => ({ stdout, stderr }) };
}

async function waitFor(predicate: () => boolean, worker: ReturnType<typeof startWorker>) {
  const deadline = Date.now() + 15000;
  while (!predicate()) {
    if (worker.child.exitCode !== null || worker.child.signalCode !== null || Date.now() > deadline)
      throw new Error(`Worker failed to reach barrier: ${JSON.stringify(worker.output())}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function stop(worker: { child: ChildProcessWithoutNullStreams; result: Promise<unknown> }) {
  if (worker.child.exitCode === null && worker.child.signalCode === null)
    worker.child.kill('SIGKILL');
  await worker.result;
}

function approval(token: string, requestId = 'request') {
  return {
    version: 2 as const,
    rootId: 'root',
    requestId,
    previewToken: token,
    approvedCapUsd: 2,
    confirmCost: true as const,
    acknowledgeUncertainCharges: true as const,
  };
}

function options() {
  return {
    compatibility,
    validate: validateStrictV2History,
    generations,
    owner: { processIdentity: 'retry-owner', handshakeNonceId: 'retry-nonce' },
    operationId: 'retry-resume',
  };
}

describe('experimental retained running-root handoff across processes', () => {
  it.each([true, false])(
    'serializes concurrent admission, same request: %s',
    async (sameRequest) => {
      const directory = mkdtempSync(join(tmpdir(), 'strict-retained-race-'));
      const path = join(directory, 'history.db');
      const start = join(directory, 'start');
      const workers: ReturnType<typeof startWorker>[] = [];
      try {
        const token = await fixture(path);
        const beforeDb = new Database(path);
        const before = snapshot(beforeDb);
        beforeDb.close();
        for (const [index, request] of ['request', sameRequest ? 'request' : 'other'].entries()) {
          workers.push(
            startWorker(path, start, join(directory, `ready-${index}`), request, token, 2),
          );
        }
        await Promise.all(
          workers.map((worker, index) =>
            waitFor(() => existsSync(join(directory, `ready-${index}`)), worker),
          ),
        );
        writeFileSync(start, 'go');
        const results = await Promise.all(workers.map((worker) => worker.result));
        expect(results.every((result) => result.code === 0)).toBe(true);
        const decisions = results.map((result) => JSON.parse(result.stdout));
        const accepted = decisions.filter((result) => result.receipt.decision === 'accepted');
        expect(accepted).toHaveLength(sameRequest ? 2 : 1);
        expect(accepted[0]).toMatchObject({
          receipt: { decision: 'accepted', code: 'accepted', generation: 2 },
        });
        if (sameRequest) {
          expect(accepted.map((result) => result.replayed).sort()).toEqual([false, true]);
          expect(accepted[0].receipt).toEqual(accepted[1].receipt);
        } else {
          expect(decisions.find((result) => result.receipt.decision === 'rejected')).toMatchObject({
            replayed: false,
            receipt: { code: 'stale_preview', generation: null },
          });
        }
        const db = new Database(path);
        try {
          prepareStrictV2Writer(db);
          expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
          expect(db.pragma('foreign_key_check')).toEqual([]);
          expect(sumRunningCaps(db)).toBe(2);
          expect(
            db.prepare("SELECT status, cost_cap_usd, owner_pid FROM runs WHERE id = 'root'").get(),
          ).toEqual({
            status: 'running',
            cost_cap_usd: 2,
            owner_pid:
              workers[
                results.findIndex(
                  (result) =>
                    JSON.parse(result.stdout).receipt.decision === 'accepted' &&
                    !JSON.parse(result.stdout).replayed,
                )
              ].child.pid,
          });
          expect(
            db
              .prepare('SELECT generation, state FROM strict_v2_attempts ORDER BY generation')
              .all(),
          ).toEqual([
            { generation: 1, state: 'drained' },
            { generation: 2, state: 'active' },
          ]);
          expect(
            db
              .prepare('SELECT operation_type FROM strict_v2_journal ORDER BY root_revision')
              .pluck()
              .all()
              .slice(-3),
          ).toEqual(['drain', 'error', 'resume']);
          const after = snapshot(db);
          expect(after.journal).toHaveLength(before.journal.length + 2);
          expect(after.operations).toHaveLength(before.operations.length + 2);
          expect(after.decisions).toHaveLength(sameRequest ? 1 : 2);
          expect(after.checkpoints).toEqual(before.checkpoints);
          expect(after.calls).toEqual(before.calls);
          expect(after.costs).toEqual(before.costs);
          expect(after.transcripts).toEqual(before.transcripts);
          const receipt = accepted[0].receipt;
          expect(
            after.decisions.map((row) =>
              JSON.parse((row as { receipt_bytes: Buffer }).receipt_bytes.toString()),
            ),
          ).toContainEqual(receipt);
          expect(
            admitExperimentalStrictV2(db, receipt.approval, options(), readStrictV2AdmissionBudget),
          ).toEqual({
            replayed: true,
            receipt,
          });
          expect(snapshot(db)).toEqual(after);
        } finally {
          db.close();
        }
      } finally {
        await Promise.all(workers.map(stop));
        rmSync(directory, { recursive: true, force: true });
      }
    },
    30000,
  );

  it.each(['interruption', 'owner', 'attempt', 'resume', 'decision', 'committed'])(
    'retains the reservation after process death at %s',
    async (mode) => {
      const directory = mkdtempSync(join(tmpdir(), 'strict-retained-crash-'));
      const path = join(directory, 'history.db');
      const start = join(directory, 'start');
      const ready = join(directory, 'ready');
      let worker: ReturnType<typeof startWorker> | undefined;
      try {
        const token = await fixture(path);
        const beforeDb = new Database(path);
        const before = snapshot(beforeDb);
        beforeDb.close();
        worker = startWorker(path, start, ready, 'request', token, 2, mode);
        await waitFor(() => existsSync(ready), worker);
        writeFileSync(start, 'go');
        await waitFor(() => worker!.output().stdout.includes('\n'), worker);
        expect(worker.output().stdout).toBe(`${mode}\n`);
        expect(worker.child.kill('SIGKILL')).toBe(true);
        expect(await worker.result).toMatchObject({ code: null, signal: 'SIGKILL' });
        const db = new Database(path);
        try {
          prepareStrictV2Writer(db);
          expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
          expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
          expect(db.pragma('foreign_key_check')).toEqual([]);
          expect(sumRunningCaps(db)).toBe(2);
          if (mode !== 'committed') {
            expect(snapshot(db)).toEqual(before);
            vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', '1.99');
            try {
              expect(
                admitExperimentalStrictV2(
                  db,
                  approval(token, 'stale'),
                  options(),
                  readStrictV2AdmissionBudget,
                ),
              ).toMatchObject({
                replayed: false,
                receipt: { decision: 'rejected', code: 'stale_preview', generation: null },
              });
            } finally {
              vi.unstubAllEnvs();
            }
            const rejected = snapshot(db);
            expect(rejected.decisions).toHaveLength(before.decisions.length + 1);
            expect({ ...rejected, decisions: before.decisions }).toEqual(before);
            const freshToken = previewStrictV2(
              db,
              'root',
              compatibility,
              validateStrictV2History,
              readStrictV2AdmissionBudget,
            ).previewToken;
            expect(freshToken).not.toBe(token);
            const result = admitExperimentalStrictV2(
              db,
              approval(freshToken),
              options(),
              readStrictV2AdmissionBudget,
            );
            expect(result).toMatchObject({
              replayed: false,
              receipt: { decision: 'accepted', generation: 2 },
            });
            expect(sumRunningCaps(db)).toBe(2);
          } else {
            const after = snapshot(db);
            expect(after.journal).toHaveLength(before.journal.length + 2);
            expect(after.operations).toHaveLength(before.operations.length + 2);
            expect(after.decisions).toHaveLength(1);
            expect(
              db
                .prepare(
                  'SELECT generation, state, worker_pid FROM strict_v2_attempts ORDER BY generation',
                )
                .all(),
            ).toEqual([
              expect.objectContaining({ generation: 1, state: 'drained' }),
              { generation: 2, state: 'active', worker_pid: worker.child.pid },
            ]);
            const receipt = JSON.parse(
              (after.decisions[0] as { receipt_bytes: Buffer }).receipt_bytes.toString(),
            );
            expect(receipt).toMatchObject({
              approval: approval(token),
              decision: 'accepted',
              generation: 2,
            });
            expect(
              admitExperimentalStrictV2(
                db,
                approval(token),
                options(),
                readStrictV2AdmissionBudget,
              ),
            ).toEqual({
              replayed: true,
              receipt,
            });
            expect(snapshot(db)).toEqual(after);
          }
        } finally {
          db.close();
        }
      } finally {
        if (worker) await stop(worker);
        rmSync(directory, { recursive: true, force: true });
      }
    },
    30000,
  );
});
