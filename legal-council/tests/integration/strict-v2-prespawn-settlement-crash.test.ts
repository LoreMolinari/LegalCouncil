import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import {
  appendStrictV2Event,
  createStrictV2InitialHistory,
} from '../../src/db/strict-v2-journal.js';
import { readVerifiedStrictV2FinalSettlement } from '../../src/db/strict-v2-final-settlement.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { verifyStrictV2FinalSettlement } from '../../src/engine/strict-validator-v2-settlement.js';
import { previewResume } from '../../src/services/run-resume.js';
import { findProcedure } from '../../src/services/run-setup.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const workerPath = fileURLToPath(
  new URL('./strict-v2-prespawn-settlement-crash-worker.ts', import.meta.url),
);
const generations = { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory };

function createFixture(path: string): void {
  const { db, input } = strictV2InitialFixture(path);
  const procedure = structuredClone(findProcedure('civil_ordinary'));
  for (const run of [input.snapshot.run.root, input.snapshot.run.children[0]]) {
    run.procedure_id = procedure.id;
    run.procedure_version = procedure.version;
  }
  input.snapshot.run.procedure = procedure;
  Object.assign(input.snapshot.run.provider, {
    provider: 'mock',
    model: 'mock',
    baseUrl: '',
    credentialScope: '',
  });
  input.snapshot.pricing.inputUsdPerMillion = 0;
  input.snapshot.pricing.outputUsdPerMillion = 0;
  input.snapshot.run.pricing = { ...input.snapshot.pricing };
  const machine = createMachineState(procedure, input.snapshot.run.root.profile, []);
  machine.status = 'running';
  input.checkpoints[0].machine = save(machine, 0);
  db.prepare(
    "UPDATE runs SET procedure_id = ?, procedure_version = ? WHERE id IN ('root', 'child')",
  ).run(procedure.id, String(procedure.version));
  setAppState(db, 'config.default_provider', 'mock');
  setAppState(db, 'config.global_budget_usd', '50');
  strictV2Write(db, () => {
    createStrictV2InitialHistory(db, input);
    const base = {
      rootId: 'root',
      generation: 1,
      workerPid: process.pid,
      processIdentity: 'test-process',
      handshakeNonceId: 'nonce',
      createdAt: 'later',
    };
    appendStrictV2Event(
      db,
      { ...base, operationId: 'drain', kind: 'drain', arguments: { state: 'drained' } },
      null,
    );
    appendStrictV2Event(db, { ...base, operationId: 'error', kind: 'error', arguments: {} }, null);
    db.exec(
      "UPDATE strict_v2_attempts SET state = 'draining'; UPDATE strict_v2_attempts SET state = 'drained', ended_at = 'later'; UPDATE runs SET status = 'errored' WHERE id = 'root'",
    );
  });
  db.close();
}

function waitForBarrier(child: ChildProcessWithoutNullStreams, point: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(
      () => reject(new Error(`Settlement barrier timed out: ${stdout} ${stderr}`)),
      15000,
    );
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.split('\n').includes(point)) {
        clearTimeout(timer);
        resolve();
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
      if (!stdout.split('\n').includes(point)) {
        clearTimeout(timer);
        reject(new Error(`Settlement exited ${code}/${signal}: ${stdout} ${stderr}`));
      }
    });
  });
}

describe('pre-spawn resumed supervisor settlement crash', () => {
  it.each(['receipt', 'child', 'root', 'committed'])(
    'preserves atomic settlement when the supervisor dies at %s',
    async (point) => {
      const directory = mkdtempSync(join(tmpdir(), 'lc-prespawn-settlement-crash-'));
      const path = join(directory, 'history.sqlite');
      let child: ChildProcessWithoutNullStreams | undefined;
      let db: Database.Database | undefined;
      try {
        createFixture(path);
        const env = { ...process.env };
        delete env.LC_CONFIG_DEFAULT_PROVIDER;
        delete env.LC_CONFIG_GLOBAL_BUDGET_USD;
        delete env.LC_MOCK_FAIL_AT;
        delete env.LC_MOCK_INTERRUPT_AFTER_TURN;
        delete env.LC_MOCK_TEST_GATE;
        child = spawn(process.execPath, [viteNode, workerPath, path, point], {
          env,
          stdio: 'pipe',
        });
        const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolve, reject) => {
            child!.once('error', reject);
            child!.once('exit', (code, signal) => resolve({ code, signal }));
          },
        );
        await waitForBarrier(child, point);
        expect(child.kill('SIGKILL')).toBe(true);
        expect(await exited).toEqual({ code: null, signal: 'SIGKILL' });
        child = undefined;

        db = new Database(path, { fileMustExist: true });
        prepareStrictV2Writer(db);
        const committed = point === 'committed';
        expect(sumRunningCaps(db)).toBe(committed ? 0 : 2);
        expect(db.prepare('SELECT id, status FROM runs ORDER BY id').all()).toEqual([
          { id: 'child', status: committed ? 'completed' : 'running' },
          { id: 'root', status: committed ? 'completed' : 'running' },
        ]);
        expect(
          db.prepare('SELECT generation, state FROM strict_v2_attempts ORDER BY generation').all(),
        ).toEqual([
          { generation: 1, state: 'drained' },
          { generation: 2, state: 'drained' },
        ]);
        const successes = db
          .prepare(
            "SELECT child_id, turn_ordinal, actor_index, call_id FROM strict_v2_call_receipts WHERE generation = 2 AND phase = 'success' ORDER BY rowid",
          )
          .all();
        expect(successes.length).toBeGreaterThan(0);
        expect(new Set(successes.map((row) => JSON.stringify(row))).size).toBe(successes.length);
        expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(successes.length);
        expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(successes.length);
        expect(
          db
            .prepare("SELECT count(*) FROM strict_v2_call_receipts WHERE phase = 'dispatch'")
            .pluck()
            .get(),
        ).toBe(successes.length);
        expect(previewResume(db, 'root').eligible).toBe(false);
        expect(db.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get()).toBe(
          committed ? 1 : 0,
        );
        if (committed)
          expect(
            readVerifiedStrictV2FinalSettlement(
              db,
              'root',
              generations,
              verifyStrictV2FinalSettlement,
            ),
          ).toMatchObject({ rootId: 'root', generation: 2, status: 'completed' });
        expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(db.pragma('foreign_key_check')).toEqual([]);
      } finally {
        if (child && child.exitCode === null && child.signalCode === null) {
          const exited = new Promise<void>((resolve) => child!.once('exit', () => resolve()));
          child.kill('SIGKILL');
          await exited;
        }
        db?.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    30000,
  );
});
