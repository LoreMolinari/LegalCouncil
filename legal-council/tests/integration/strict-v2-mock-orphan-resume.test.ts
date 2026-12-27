import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import { canonicalJson } from '../../src/db/strict-v2-canonical.js';
import {
  observeStrictV2DeadOwner,
  recoverStrictV2DeadOwner,
} from '../../src/db/strict-v2-dead-owner-recovery.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { previewResume } from '../../src/services/run-resume.js';
import { findProcedure } from '../../src/services/run-setup.js';
import { adaptVerifiedStrictV2GenerationHistory } from '../../src/services/strict-v2-experimental.js';
import { challengeStrictV2Child } from '../../src/services/strict-v2-handshake.js';
import type { ChildCheckpoint } from '../../src/types/run-store.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const bootstrapWorker = fileURLToPath(
  new URL('../services/strict-v2-bootstrap-child-worker.ts', import.meta.url),
);
const resumeWorker = fileURLToPath(
  new URL('../services/strict-v2-resume-child-worker.ts', import.meta.url),
);
const compatibility = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: '',
};
const generations = { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory };

function outcome(child: ChildProcess) {
  return new Promise<unknown>((resolve, reject) => {
    child.on('message', (message) => {
      if (message && typeof message === 'object' && 'result' in message) resolve(message);
    });
    child.once('error', reject);
    child.once('exit', () => reject(new Error('Child exited without reporting an outcome')));
  });
}

describe('mock subprocess orphan recovery and retained reservation', () => {
  it('continues a committed checkpoint after a real crash without repeating successful calls', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-mock-orphan-'));
    const path = join(directory, 'history.db');
    const inputPath = join(directory, 'prepared.json');
    const barrierPath = join(directory, 'checkpoint');
    const approvalPath = join(directory, 'approval.json');
    const { db, input } = strictV2InitialFixture(path);
    const children: ChildProcess[] = [];
    const env = { ...process.env };
    delete env.LC_CONFIG_GLOBAL_BUDGET_USD;
    delete env.LC_CONFIG_DEFAULT_PROVIDER;
    try {
      const snapshot = structuredClone(input.snapshot);
      const root = snapshot.run.root;
      const procedure = findProcedure('civil_ordinary');
      root.procedure_id = procedure.id;
      root.procedure_version = procedure.version;
      snapshot.run.procedure = procedure;
      snapshot.run.children[0] = { ...root, id: 'root-1' };
      snapshot.run.provider = {
        ...snapshot.run.provider,
        provider: 'mock',
        baseUrl: '',
        model: 'mock',
        credentialScope: '',
      };
      snapshot.pricing.inputUsdPerMillion = 0;
      snapshot.pricing.outputUsdPerMillion = 0;
      snapshot.run.pricing = { ...snapshot.pricing };
      const machine = createMachineState(procedure, root.profile, root.axes);
      machine.status = 'running';
      const checkpoints = [
        {
          version: 1,
          childId: 'root-1',
          revision: 1,
          machine: save(machine, 0),
          openTurn: null,
          terminal: null,
        },
      ];
      db.exec("DELETE FROM runs WHERE id IN ('child', 'root')");
      db.prepare(
        `INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs, axes_json,
          profile_json, cost_estimate_usd, cost_cap_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        root.id,
        root.case_id,
        root.procedure_id,
        String(root.procedure_version),
        root.n_runs,
        canonicalJson(root.axes),
        canonicalJson(root.profile),
        root.cost_estimate_usd,
        root.cost_cap_usd,
      );
      db.prepare(
        'INSERT INTO dossier (id, case_id, facts, issues, timeline, finalized) VALUES (?, ?, ?, ?, ?, 1)',
      ).run(
        snapshot.run.dossier.id,
        root.case_id,
        snapshot.run.dossier.facts,
        snapshot.run.dossier.issues,
        snapshot.run.dossier.timeline,
      );
      setAppState(db, 'config.global_budget_usd', '2');
      setAppState(db, 'config.default_provider', 'mock');
      writeFileSync(inputPath, JSON.stringify({ snapshot, checkpoints }));

      const first = spawn(
        process.execPath,
        [viteNode, bootstrapWorker, path, inputPath, 'execute', '', barrierPath],
        { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env },
      );
      children.push(first);
      const firstExit = once(first, 'exit');
      const firstIdentity = await challengeStrictV2Child(first, { rootId: 'root', generation: 1 });
      const deadline = Date.now() + 15000;
      while (!existsSync(barrierPath)) {
        if (first.exitCode !== null || first.signalCode !== null || Date.now() >= deadline)
          throw new Error('First child did not reach its checkpoint barrier');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('active');
      const observed = observeStrictV2DeadOwner(db, 'root');
      expect(observed).toMatchObject({
        generation: 1,
        workerPid: firstIdentity.pid,
        processIdentity: firstIdentity.processIdentity,
        handshakeNonceId: firstIdentity.handshakeId,
      });
      expect(() => recoverStrictV2DeadOwner(db, observed!)).toThrow(/database is locked/);
      expect(first.kill('SIGKILL')).toBe(true);
      expect(await firstExit).toEqual([null, 'SIGKILL']);

      const checkpointBytes = db
        .prepare('SELECT checkpoint_bytes FROM strict_v2_checkpoints')
        .pluck()
        .get() as Buffer;
      const checkpoint = JSON.parse(checkpointBytes.toString()) as ChildCheckpoint;
      expect(checkpoint).toMatchObject({ openTurn: null, terminal: null });
      expect(checkpoint.machine.turnsTaken).toBeGreaterThan(0);
      expect(checkpoint.machine.turnResults).not.toEqual({});
      const firstCalls = db
        .prepare(
          "SELECT call_id FROM strict_v2_call_receipts WHERE phase = 'success' ORDER BY rowid",
        )
        .pluck()
        .all() as string[];
      expect(firstCalls.length).toBeGreaterThan(0);
      expect(db.prepare('SELECT count(*) FROM run_outcomes').pluck().get()).toBe(0);
      expect(sumRunningCaps(db)).toBe(2);
      expect(recoverStrictV2DeadOwner(db, observed!)).toBe(true);
      expect(recoverStrictV2DeadOwner(db, observed!)).toBe(false);
      expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('orphaned');
      const staleWrites = strictV2WorkerWrites({
        db,
        generation: 1,
        processIdentity: firstIdentity.processIdentity,
        handshakeNonceId: firstIdentity.handshakeId,
      });
      expect(() => staleWrites.verifyLease(firstIdentity, { rootId: 'root', epoch: 1 })).toThrow(
        'attempt is orphaned',
      );
      expect(sumRunningCaps(db)).toBe(2);
      expect(previewResume(db, 'root').eligible).toBe(false);

      expect(
        previewStrictV2(
          db,
          'root',
          compatibility,
          validateStrictV2History,
          readStrictV2AdmissionBudget,
          generations,
        ).replayValid,
      ).toBe(false);
      const preview = previewStrictV2(
        db,
        'root',
        compatibility,
        validateStrictV2History,
        readStrictV2AdmissionBudget,
        generations,
        validateStrictV2GenerationPolicy,
      );
      expect(preview).toMatchObject({
        eligible: false,
        admissionAllowed: false,
        replayValid: true,
        lifetimeCapUsd: 2,
      });
      writeFileSync(
        approvalPath,
        JSON.stringify({
          version: 2,
          rootId: 'root',
          requestId: 'mock-orphan-resume',
          previewToken: preview.previewToken,
          approvedCapUsd: 2,
          confirmCost: true,
          acknowledgeUncertainCharges: true,
        }),
      );
      const second = spawn(process.execPath, [viteNode, resumeWorker, path, approvalPath], {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        env,
      });
      children.push(second);
      const secondOutcome = outcome(second);
      const secondExit = once(second, 'exit');
      const secondIdentity = await challengeStrictV2Child(second, {
        rootId: 'root',
        generation: 2,
      });
      expect(await secondOutcome).toEqual({ result: 'completed' });
      expect(await secondExit).toEqual([0, null]);
      expect(
        db
          .prepare(
            'SELECT generation, worker_pid, process_identity, handshake_nonce_id, state FROM strict_v2_attempts ORDER BY generation',
          )
          .all(),
      ).toEqual([
        {
          generation: 1,
          worker_pid: firstIdentity.pid,
          process_identity: firstIdentity.processIdentity,
          handshake_nonce_id: firstIdentity.handshakeId,
          state: 'orphaned',
        },
        {
          generation: 2,
          worker_pid: secondIdentity.pid,
          process_identity: secondIdentity.processIdentity,
          handshake_nonce_id: secondIdentity.handshakeId,
          state: 'drained',
        },
      ]);
      expect(
        db.prepare('SELECT decision, code, generation FROM strict_v2_resume_decisions').get(),
      ).toEqual({ decision: 'accepted', code: 'accepted', generation: 2 });
      const calls = db
        .prepare(
          "SELECT generation, call_id FROM strict_v2_call_receipts WHERE phase = 'success' ORDER BY rowid",
        )
        .all() as { generation: number; call_id: string }[];
      expect(calls.filter((call) => call.generation === 1).map((call) => call.call_id)).toEqual(
        firstCalls,
      );
      expect(calls.some((call) => call.generation === 2)).toBe(true);
      expect(new Set(calls.map((call) => call.call_id)).size).toBe(calls.length);
      const dispatches = db
        .prepare(
          "SELECT generation, call_id FROM strict_v2_call_receipts WHERE phase = 'dispatch' ORDER BY rowid",
        )
        .all();
      expect(dispatches).toEqual(calls);
      expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(calls.length);
      expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(calls.length);
      expect(db.prepare('SELECT count(*) FROM run_outcomes').pluck().get()).toBe(1);
      expect(db.prepare("SELECT status, cost_cap_usd FROM runs WHERE id = 'root'").get()).toEqual({
        status: 'running',
        cost_cap_usd: 2,
      });
      expect(sumRunningCaps(db)).toBe(2);
      expect(previewResume(db, 'root').eligible).toBe(false);
      expect(adaptVerifiedStrictV2GenerationHistory(db, 'root', compatibility).state.status).toBe(
        'running',
      );
      expect(() => staleWrites.verifyLease(firstIdentity, { rootId: 'root', epoch: 1 })).toThrow(
        'inactive generation',
      );
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      await Promise.all(
        children.map(async (child) => {
          if (child.exitCode === null && child.signalCode === null) {
            const exit = once(child, 'exit');
            child.kill('SIGKILL');
            await exit;
          }
        }),
      );
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30000);
});
