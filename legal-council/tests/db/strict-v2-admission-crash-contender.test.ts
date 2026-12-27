import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from './strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const viteNodePath = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const crashWorker = fileURLToPath(
  new URL('./strict-v2-admission-crash-worker.ts', import.meta.url),
);
const admissionWorker = fileURLToPath(new URL('./strict-v2-admission-worker.ts', import.meta.url));
const compatibility = {
  engineRevision: 'strict-worker-v1',
  pricingVersion: 'token-v1',
  credentialScope: 'account:1',
} as const;

function startWorker(script: string, args: string[]) {
  const child = spawn(process.execPath, [viteNodePath, script, ...args], { stdio: 'pipe' });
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

async function waitFor(
  predicate: () => boolean,
  worker: ReturnType<typeof startWorker>,
): Promise<void> {
  const deadline = Date.now() + 15000;
  while (!predicate()) {
    if (worker.child.exitCode !== null || worker.child.signalCode !== null || Date.now() > deadline)
      throw new Error(`Worker did not reach barrier: ${JSON.stringify(worker.output())}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('experimental admission crash with a waiting contender', () => {
  it('rolls back an uncommitted decision before the same request can be admitted once', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-admission-crash-race-'));
    const path = join(directory, 'history.sqlite');
    const ready = join(directory, 'ready');
    const start = join(directory, 'start');
    const workers: ReturnType<typeof startWorker>[] = [];
    let db: Database.Database | undefined;
    try {
      const fixture = strictV2InitialFixture(path);
      db = fixture.db;
      publishAcceptedActorHistory(db, fixture.input);
      const token = previewStrictV2(
        db,
        'root',
        compatibility,
        validateStrictV2History,
        readStrictV2AdmissionBudget,
      ).previewToken;
      const priorRevision = db
        .prepare("SELECT root_revision FROM strict_v2_roots WHERE root_id = 'root'")
        .pluck()
        .get();
      db.close();
      db = undefined;

      const contender = startWorker(admissionWorker, [
        path,
        start,
        ready,
        'request',
        '2',
        token,
        'experimental',
      ]);
      workers.push(contender);
      await waitFor(() => existsSync(ready), contender);

      const crashing = startWorker(crashWorker, [path, 'decision', token]);
      workers.push(crashing);
      await waitFor(() => crashing.output().stdout.includes('decision\n'), crashing);
      writeFileSync(start, 'go');
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(contender.child.exitCode).toBeNull();
      expect(contender.child.signalCode).toBeNull();

      expect(crashing.child.kill('SIGKILL')).toBe(true);
      expect(await crashing.result).toEqual({ code: null, signal: 'SIGKILL' });
      const result = await contender.result;
      expect(result, contender.output().stderr).toEqual({ code: 0, signal: null });
      const admitted = JSON.parse(contender.output().stdout);
      expect(admitted).toMatchObject({
        replayed: false,
        receipt: { decision: 'accepted', code: 'accepted', generation: 2 },
      });

      db = new Database(path);
      prepareStrictV2Writer(db);
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db.pragma('foreign_key_check')).toEqual([]);
      expect(sumRunningCaps(db)).toBe(2);
      expect(db.prepare("SELECT status, cost_cap_usd FROM runs WHERE id = 'root'").get()).toEqual({
        status: 'running',
        cost_cap_usd: 2,
      });
      expect(
        db
          .prepare(
            "SELECT active_generation, root_revision FROM strict_v2_roots WHERE root_id = 'root'",
          )
          .get(),
      ).toEqual({ active_generation: 2, root_revision: Number(priorRevision) + 1 });
      expect(
        db
          .prepare(
            "SELECT generation, state, process_identity FROM strict_v2_attempts WHERE root_id = 'root' ORDER BY generation",
          )
          .all(),
      ).toEqual([
        { generation: 1, state: 'drained', process_identity: 'test-process' },
        { generation: 2, state: 'active', process_identity: 'race-owner' },
      ]);
      expect(db.prepare('SELECT COUNT(*) FROM strict_v2_resume_decisions').pluck().get()).toBe(1);
      expect(
        db
          .prepare("SELECT operation_id FROM strict_v2_journal WHERE operation_type = 'resume'")
          .pluck()
          .all(),
      ).toEqual(['resume-request']);
      expect(
        db
          .prepare("SELECT operation_id FROM strict_v2_operation_receipts WHERE kind = 'resume'")
          .pluck()
          .all(),
      ).toEqual(['resume-request']);

      const replay = admitExperimentalStrictV2(
        db,
        {
          version: 2,
          rootId: 'root',
          requestId: 'request',
          previewToken: token,
          approvedCapUsd: 2,
          confirmCost: true,
          acknowledgeUncertainCharges: true,
        },
        {
          compatibility,
          validate: validateStrictV2History,
          generations: {
            replay: replayStrictV2Generations,
            verify: verifyStrictV2GenerationHistory,
          },
          owner: { processIdentity: 'retry-owner', handshakeNonceId: 'retry-nonce' },
          operationId: 'retry-resume',
        },
        readStrictV2AdmissionBudget,
      );
      expect(replay).toEqual({ replayed: true, receipt: admitted.receipt });
      expect(db.prepare('SELECT COUNT(*) FROM strict_v2_attempts').pluck().get()).toBe(2);
      expect(sumRunningCaps(db)).toBe(2);
    } finally {
      for (const { child } of workers) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
      await Promise.allSettled(workers.map(({ result }) => result));
      if (db?.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30000);
});
