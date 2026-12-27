import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import { readConfig } from '../../src/services/settings.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from './strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const workerPath = fileURLToPath(
  new URL('./strict-v2-admission-budget-race-worker.ts', import.meta.url),
);
const viteNodePath = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);

function startWorker(
  path: string,
  action: string,
  token: string,
  ready: string,
  start: string,
  budget = '10000',
) {
  const env = { ...process.env, LC_CONFIG_GLOBAL_BUDGET_USD: budget };
  const child = spawn(
    process.execPath,
    [viteNodePath, workerPath, path, action, token, ready, start],
    {
      env,
      stdio: 'pipe',
    },
  );
  let stderr = '';
  let stdout = '';
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  const result = new Promise<{ code: number | null; stderr: string; stdout: string }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve({ code, stderr, stdout }));
    },
  );
  return { child, result };
}

async function waitReady(path: string, worker: ReturnType<typeof startWorker>) {
  const deadline = Date.now() + 15000;
  while (!existsSync(path)) {
    if (worker.child.exitCode !== null || worker.child.signalCode !== null || Date.now() > deadline)
      throw new Error('Budget race worker failed to reach barrier');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('experimental admission and authoritative budget writes', () => {
  it('rejects a preview made with a different effective process budget', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-admission-budget-env-'));
    const path = join(directory, 'history.db');
    const { db, input } = strictV2InitialFixture(path);
    let worker: ReturnType<typeof startWorker> | undefined;
    try {
      publishAcceptedActorHistory(db, input);
      setAppState(db, 'config.global_budget_usd', '2');
      const token = previewStrictV2(
        db,
        'root',
        {
          engineRevision: 'strict-worker-v1',
          pricingVersion: 'token-v1',
          credentialScope: 'account:1',
        },
        validateStrictV2History,
        readStrictV2AdmissionBudget,
      ).previewToken;
      db.close();
      const ready = join(directory, 'ready');
      const start = join(directory, 'start');
      worker = startWorker(path, 'admit', token, ready, start, '1.99');
      await waitReady(ready, worker);
      writeFileSync(start, 'go');
      const result = await worker.result;
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout).receipt.code).toBe('stale_preview');
      const reopened = new Database(path);
      try {
        expect(sumRunningCaps(reopened)).toBe(0);
        expect(reopened.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(1);
        expect(
          reopened.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get(),
        ).toBe(1);
        expect(reopened.pragma('integrity_check', { simple: true })).toBe('ok');
      } finally {
        reopened.close();
      }
    } finally {
      if (worker && worker.child.exitCode === null && worker.child.signalCode === null)
        worker.child.kill('SIGKILL');
      if (worker) await worker.result;
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30000);

  it('serializes a budget reduction against the full-cap reservation across processes', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-admission-budget-race-'));
    const path = join(directory, 'history.db');
    const { db, input } = strictV2InitialFixture(path);
    const workers: ReturnType<typeof startWorker>[] = [];
    try {
      publishAcceptedActorHistory(db, input);
      setAppState(db, 'config.global_budget_usd', '2');
      const token = previewStrictV2(
        db,
        'root',
        {
          engineRevision: 'strict-worker-v1',
          pricingVersion: 'token-v1',
          credentialScope: 'account:1',
        },
        validateStrictV2History,
        readStrictV2AdmissionBudget,
      ).previewToken;
      db.close();
      const start = join(directory, 'start');
      const ready = [join(directory, 'ready-admit'), join(directory, 'ready-lower')];
      workers.push(
        startWorker(path, 'admit', token, ready[0], start),
        startWorker(path, 'lower', token, ready[1], start),
      );
      await Promise.all(workers.map((worker, index) => waitReady(ready[index], worker)));
      writeFileSync(start, 'go');
      const [admission, lower] = await Promise.all(workers.map((worker) => worker.result));
      expect(admission.code).toBe(0);
      const receipt = JSON.parse(admission.stdout).receipt;
      const reopened = new Database(path);
      try {
        const budget = Number(readConfig(reopened).global_budget_usd.value);
        const reserved = sumRunningCaps(reopened);
        expect(reserved).toBeLessThanOrEqual(budget);
        expect(reopened.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(reopened.pragma('foreign_key_check')).toEqual([]);
        if (receipt.decision === 'accepted') {
          expect(lower.code).toBe(1);
          expect(lower.stderr).toMatch(/cannot be lower/);
          expect({ budget, reserved }).toEqual({ budget: 2, reserved: 2 });
          expect(
            reopened.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get(),
          ).toBe(1);
        } else {
          expect(lower.code).toBe(0);
          expect(receipt.code).toBe('stale_preview');
          expect({ budget, reserved }).toEqual({ budget: 1, reserved: 0 });
          expect(
            reopened.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get(),
          ).toBe(1);
        }
      } finally {
        reopened.close();
      }
    } finally {
      for (const worker of workers)
        if (worker.child.exitCode === null && worker.child.signalCode === null)
          worker.child.kill('SIGKILL');
      await Promise.allSettled(workers.map((worker) => worker.result));
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30000);
});
