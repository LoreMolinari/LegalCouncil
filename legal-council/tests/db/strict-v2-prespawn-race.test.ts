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
import { claimStrictV2Parent } from '../../src/db/strict-v2-parent-claim.js';
import { admitStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-admission.js';
import { abandonStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-abandon.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from './strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const workerPath = fileURLToPath(new URL('./strict-v2-prespawn-race-worker.ts', import.meta.url));
const inputs = {
  compatibility: {
    engineRevision: 'strict-worker-v1' as const,
    pricingVersion: 'token-v1' as const,
    credentialScope: 'account:1',
  },
  validate: validateStrictV2History,
  generations: { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
  validateGenerations: validateStrictV2GenerationPolicy,
};

function startWorker(
  path: string,
  start: string,
  ready: string,
  mode: string,
  request: string,
  token: string,
) {
  const child = spawn(
    process.execPath,
    [viteNode, workerPath, path, start, ready, mode, request, token],
    {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: process.env,
    },
  );
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const result = new Promise<{ result?: any; error?: string }>((resolve, reject) => {
    child.once('message', (message) => resolve(message as { result?: any; error?: string }));
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code !== 0) reject(new Error(`Worker exited ${code}: ${stderr}`));
    });
  });
  return { child, result };
}

async function waitReady(path: string, worker: ReturnType<typeof startWorker>) {
  const deadline = Date.now() + 10000;
  while (!existsSync(path)) {
    if (worker.child.exitCode !== null || Date.now() > deadline)
      throw new Error('Pre-spawn race worker did not reach barrier');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function fixture(path: string) {
  const { db, input } = strictV2InitialFixture(path);
  publishAcceptedActorHistory(db, input);
  setAppState(db, 'config.global_budget_usd', '10');
  const preview = previewStrictV2(
    db,
    'root',
    inputs.compatibility,
    inputs.validate,
    readStrictV2AdmissionBudget,
    inputs.generations,
    inputs.validateGenerations,
  );
  return {
    db,
    approval: {
      version: 2 as const,
      rootId: 'root',
      requestId: 'request-first',
      previewToken: preview.previewToken,
      approvedCapUsd: 2,
      confirmCost: true as const,
      acknowledgeUncertainCharges: true as const,
    },
  };
}

describe('pre-spawn process races', () => {
  it.each(['same', 'different'] as const)(
    'serializes %s admission IDs',
    async (ids) => {
      const dir = mkdtempSync(join(tmpdir(), 'lc-prespawn-race-'));
      const path = join(dir, 'test.db');
      const start = join(dir, 'start');
      const ready = [join(dir, 'first'), join(dir, 'second')];
      const workers: ReturnType<typeof startWorker>[] = [];
      try {
        const { db, approval } = fixture(path);
        db.close();
        workers.push(
          startWorker(path, start, ready[0], 'admit', approval.requestId, approval.previewToken),
          startWorker(
            path,
            start,
            ready[1],
            'admit',
            ids === 'same' ? approval.requestId : 'other',
            approval.previewToken,
          ),
        );
        await Promise.all(workers.map((worker, index) => waitReady(ready[index], worker)));
        writeFileSync(start, 'go');
        const messages = await Promise.all(workers.map((worker) => worker.result));
        expect(messages.map((message) => message.error)).toEqual([undefined, undefined]);
        const results = messages.map((message) => message.result);
        expect(results.filter((result) => result.capability)).toHaveLength(1);
        expect(results.filter((result) => result.receipt.decision === 'accepted')).toHaveLength(
          ids === 'same' ? 2 : 1,
        );
        if (ids === 'same')
          expect(results.map((result) => result.replayed).sort()).toEqual([false, true]);
        else
          expect(
            results.find((result) => result.receipt.decision === 'rejected').receipt.code,
          ).toBe('stale_preview');
        const check = new Database(path);
        try {
          expect(sumRunningCaps(check)).toBe(2);
          expect(
            check.prepare('SELECT count(*) FROM strict_v2_spawn_capabilities').pluck().get(),
          ).toBe(1);
          expect(
            check
              .prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2')
              .pluck()
              .get(),
          ).toBe('unbound');
          expect(check.pragma('integrity_check', { simple: true })).toBe('ok');
        } finally {
          check.close();
        }
      } finally {
        for (const worker of workers)
          if (worker.child.exitCode === null) worker.child.kill('SIGKILL');
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30000,
  );

  it.each(['abandon', 'recover'] as const)(
    'serializes bind against %s and retains the reservation',
    async (mode) => {
      const dir = mkdtempSync(join(tmpdir(), 'lc-prespawn-bind-race-'));
      const path = join(dir, 'test.db');
      const start = join(dir, 'start');
      const ready = [join(dir, 'first'), join(dir, 'second')];
      const workers: ReturnType<typeof startWorker>[] = [];
      try {
        const { db, approval } = fixture(path);
        const parent = mode === 'recover' ? claimStrictV2Parent(db, 'root') : undefined;
        const admission = admitStrictV2Prespawn(
          db,
          approval,
          { ...inputs, parentClaim: parent },
          readStrictV2AdmissionBudget,
        );
        parent?.release();
        if (admission.replayed || !admission.capability) throw new Error('Missing capability');
        db.close();
        workers.push(
          startWorker(path, start, ready[0], 'bind', '', ''),
          startWorker(path, start, ready[1], mode, '', ''),
        );
        workers[0].child.send({ capability: admission.capability });
        await Promise.all(workers.map((worker, index) => waitReady(ready[index], worker)));
        writeFileSync(start, 'go');
        const messages = await Promise.all(workers.map((worker) => worker.result));
        expect(messages.filter((message) => message.result)).toHaveLength(1);
        expect(messages.filter((message) => message.error)).toHaveLength(1);
        const check = new Database(path);
        try {
          prepareStrictV2Writer(check);
          const state = check
            .prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2')
            .pluck()
            .get();
          expect(['active', 'abandoned']).toContain(state);
          expect(
            check.prepare('SELECT count(*) FROM strict_v2_spawn_capability_bindings').pluck().get(),
          ).toBe(state === 'active' ? 1 : 0);
          expect(sumRunningCaps(check)).toBe(2);
          expect(check.pragma('integrity_check', { simple: true })).toBe('ok');
        } finally {
          check.close();
        }
      } finally {
        for (const worker of workers)
          if (worker.child.exitCode === null) worker.child.kill('SIGKILL');
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30000,
  );

  it('serializes competing readmissions after abandonment', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-prespawn-readmit-race-'));
    const path = join(dir, 'test.db');
    const start = join(dir, 'start');
    const ready = [join(dir, 'first'), join(dir, 'second')];
    const workers: ReturnType<typeof startWorker>[] = [];
    try {
      const { db, approval } = fixture(path);
      expect(
        admitStrictV2Prespawn(db, approval, inputs, readStrictV2AdmissionBudget).receipt.decision,
      ).toBe('accepted');
      abandonStrictV2Prespawn(db, 'root', 2);
      const preview = previewStrictV2(
        db,
        'root',
        inputs.compatibility,
        inputs.validate,
        readStrictV2AdmissionBudget,
        inputs.generations,
        inputs.validateGenerations,
      );
      expect(preview.replayValid).toBe(true);
      db.close();
      workers.push(
        startWorker(path, start, ready[0], 'admit', 'readmit-first', preview.previewToken),
        startWorker(path, start, ready[1], 'admit', 'readmit-second', preview.previewToken),
      );
      await Promise.all(workers.map((worker, index) => waitReady(ready[index], worker)));
      writeFileSync(start, 'go');
      const messages = await Promise.all(workers.map((worker) => worker.result));
      expect(messages.map((message) => message.error)).toEqual([undefined, undefined]);
      const results = messages.map((message) => message.result);
      expect(results.filter((result) => result.capability)).toHaveLength(1);
      expect(results.filter((result) => result.receipt.decision === 'accepted')).toHaveLength(1);
      expect(results.find((result) => result.receipt.decision === 'rejected').receipt.code).toBe(
        'stale_preview',
      );
      const check = new Database(path);
      try {
        expect(sumRunningCaps(check)).toBe(2);
        expect(check.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(3);
        expect(check.pragma('integrity_check', { simple: true })).toBe('ok');
      } finally {
        check.close();
      }
    } finally {
      for (const worker of workers)
        if (worker.child.exitCode === null) worker.child.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
});
