import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { buildSync } from 'esbuild';
import { describe, expect, it } from 'vitest';
import {
  decideStrictV2Admission,
  lookupStrictV2Admission,
} from '../../src/db/strict-v2-admission.js';
import { canonicalJson, canonicalJsonSha256 } from '../../src/db/strict-v2-canonical.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from './strict-v2-accepted-fixture.js';
import { strictV2Fixture } from './strict-v2-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const approval = {
  version: 2 as const,
  rootId: 'root',
  requestId: 'request',
  previewToken: 'token',
  approvedCapUsd: 10,
  confirmCost: true as const,
  acknowledgeUncertainCharges: true as const,
};

function counts(db: Database.Database): number[] {
  return ['strict_v2_resume_decisions', 'strict_v2_attempts', 'strict_v2_journal'].map(
    (table) => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number,
  );
}

interface Result {
  code: number | null;
  stdout: string;
  stderr: string;
}

function startWorker(
  script: string,
  args: string[],
): {
  child: ChildProcess;
  result: Promise<Result>;
} {
  const child = spawn(process.execPath, [script, ...args], {
    env: { ...process.env, NODE_PATH: resolve('node_modules') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr!.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const result = new Promise<Result>((resolveResult, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolveResult({ code, stdout, stderr }));
  });
  return { child, result };
}

async function waitReady(path: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 8000;
  while (!existsSync(path)) {
    if (child.exitCode !== null || child.signalCode !== null || Date.now() > deadline)
      throw new Error(`worker did not reach barrier (exit ${child.exitCode})`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
}

describe('fail-closed strict v2 admission receipts', () => {
  it('persists a refusal and reconciles exact retries without execution changes', () => {
    const db = strictV2Fixture();
    try {
      expect(lookupStrictV2Admission(db, 'root', 'request')).toEqual({
        status: 'pending_or_unknown',
      });
      const first = decideStrictV2Admission(db, approval);
      expect(first.replayed).toBe(false);
      expect(first.receipt).toMatchObject({
        approval,
        decision: 'rejected',
        code: 'admission_unavailable',
        generation: null,
      });
      expect(lookupStrictV2Admission(db, 'root', 'request')).toEqual({
        status: 'recorded',
        receipt: first.receipt,
      });
      expect(decideStrictV2Admission(db, approval)).toEqual({
        replayed: true,
        receipt: first.receipt,
      });
      expect(() => decideStrictV2Admission(db, { ...approval, approvedCapUsd: 9 })).toThrow(
        /approval conflict/,
      );
      expect(counts(db)).toEqual([1, 1, 0]);
    } finally {
      db.close();
    }
  });

  it('rolls back an insert that aborts after the receipt was written', () => {
    const db = strictV2Fixture();
    try {
      db.exec(`CREATE TRIGGER admission_test_abort AFTER INSERT ON strict_v2_resume_decisions
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END;`);
      expect(() => decideStrictV2Admission(db, approval)).toThrow(/injected failure/);
      expect(counts(db)).toEqual([0, 1, 0]);
      expect(lookupStrictV2Admission(db, 'root', 'request')).toEqual({
        status: 'pending_or_unknown',
      });
      db.exec('DROP TRIGGER admission_test_abort');
      expect(decideStrictV2Admission(db, approval).replayed).toBe(false);
    } finally {
      db.close();
    }
  });

  it('refuses to replay or expose an unverified acceptance as authority', () => {
    const db = strictV2Fixture();
    const receipt = {
      approval,
      decision: 'accepted',
      code: 'accepted',
      generation: 1,
      decidedAt: 'now',
    };
    try {
      db.prepare(
        'INSERT INTO strict_v2_resume_decisions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        approval.rootId,
        approval.requestId,
        Buffer.from(canonicalJson(approval)),
        canonicalJsonSha256(approval),
        receipt.decision,
        receipt.code,
        Buffer.from(canonicalJson(receipt)),
        canonicalJsonSha256(receipt),
        receipt.generation,
        receipt.decidedAt,
      );
      expect(() => decideStrictV2Admission(db, approval)).toThrow(/provenance/);
      expect(() => lookupStrictV2Admission(db, 'root', 'request')).toThrow(/provenance/);
    } finally {
      db.close();
    }
  });

  for (const secondCap of [10, 9]) {
    it(`serializes two processes racing on one request with second cap ${secondCap}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'lc-v2-admission-'));
      const path = join(dir, 'test.db');
      const script = join(dir, 'worker.cjs');
      const start = join(dir, 'start');
      const readyOne = join(dir, 'ready-one');
      const readyTwo = join(dir, 'ready-two');
      let first: ReturnType<typeof startWorker> | undefined;
      let second: ReturnType<typeof startWorker> | undefined;
      try {
        const db = strictV2Fixture(path);
        db.pragma('journal_mode = WAL');
        db.close();
        buildSync({
          entryPoints: [resolve('tests/db/strict-v2-admission-worker.ts')],
          outfile: script,
          bundle: true,
          platform: 'node',
          format: 'cjs',
          packages: 'external',
          logLevel: 'silent',
        });
        first = startWorker(script, [path, start, readyOne, 'request', '10']);
        second = startWorker(script, [path, start, readyTwo, 'request', String(secondCap)]);
        await Promise.all([waitReady(readyOne, first.child), waitReady(readyTwo, second.child)]);
        writeFileSync(start, 'go');
        const results = await Promise.all([first.result, second.result]);
        const successes = results.filter((result) => result.code === 0);
        if (secondCap === 10) {
          expect(successes).toHaveLength(2);
          const receipts = successes.map((result) => JSON.parse(result.stdout));
          expect(receipts.map((result) => result.replayed).sort()).toEqual([false, true]);
          expect(receipts[0].receipt).toEqual(receipts[1].receipt);
        } else {
          expect(successes).toHaveLength(1);
          expect(results.find((result) => result.code !== 0)?.stderr).toMatch(/approval conflict/);
        }
        const reopened = new Database(path);
        try {
          prepareStrictV2Writer(reopened);
          const original = JSON.parse(successes[0].stdout);
          expect(lookupStrictV2Admission(reopened, 'root', 'request')).toEqual({
            status: 'recorded',
            receipt: original.receipt,
          });
          expect(decideStrictV2Admission(reopened, original.receipt.approval)).toEqual({
            replayed: true,
            receipt: original.receipt,
          });
          expect(counts(reopened)).toEqual([1, 1, 0]);
        } finally {
          reopened.close();
        }
      } finally {
        first?.child.kill();
        second?.child.kill();
        if (first) await first.result;
        if (second) await second.result;
        rmSync(dir, { recursive: true, force: true });
      }
    }, 20000);
  }

  for (const sameRequest of [true, false]) {
    it(`serializes experimental acceptance for ${sameRequest ? 'the same' : 'different'} request ids`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'lc-v2-accepted-race-'));
      const path = join(dir, 'test.db');
      const script = join(dir, 'worker.cjs');
      const start = join(dir, 'start');
      const readyOne = join(dir, 'ready-one');
      const readyTwo = join(dir, 'ready-two');
      let first: ReturnType<typeof startWorker> | undefined;
      let second: ReturnType<typeof startWorker> | undefined;
      try {
        const { db, input } = strictV2InitialFixture(path);
        publishAcceptedActorHistory(db, input);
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
        buildSync({
          entryPoints: [resolve('tests/db/strict-v2-admission-worker.ts')],
          outfile: script,
          bundle: true,
          platform: 'node',
          format: 'cjs',
          packages: 'external',
          logLevel: 'silent',
        });
        first = startWorker(script, [path, start, readyOne, 'request', '2', token, 'experimental']);
        second = startWorker(script, [
          path,
          start,
          readyTwo,
          sameRequest ? 'request' : 'other',
          '2',
          token,
          'experimental',
        ]);
        await Promise.all([waitReady(readyOne, first.child), waitReady(readyTwo, second.child)]);
        writeFileSync(start, 'go');
        const results = await Promise.all([first.result, second.result]);
        const successes = results.filter((result) => result.code === 0);
        expect(successes).toHaveLength(2);
        const receipts = successes.map((result) => JSON.parse(result.stdout));
        if (sameRequest) {
          expect(receipts.map((result) => result.replayed).sort()).toEqual([false, true]);
          expect(receipts[0].receipt).toEqual(receipts[1].receipt);
        } else {
          expect(receipts.map((result) => result.receipt.code).sort()).toEqual([
            'accepted',
            'stale_preview',
          ]);
        }
        const reopened = new Database(path);
        try {
          expect(
            reopened.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get(),
          ).toBe(sameRequest ? 1 : 2);
          expect(reopened.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(2);
          expect(reopened.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe(
            'running',
          );
        } finally {
          reopened.close();
        }
      } finally {
        first?.child.kill();
        second?.child.kill();
        if (first) await first.result;
        if (second) await second.result;
        rmSync(dir, { recursive: true, force: true });
      }
    }, 20000);

    it(`serializes diagnostic refusals for ${sameRequest ? 'the same' : 'different'} request ids`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'lc-v2-diagnostic-race-'));
      const path = join(dir, 'test.db');
      const script = join(dir, 'worker.cjs');
      const start = join(dir, 'start');
      const readyOne = join(dir, 'ready-one');
      const readyTwo = join(dir, 'ready-two');
      let first: ReturnType<typeof startWorker> | undefined;
      let second: ReturnType<typeof startWorker> | undefined;
      try {
        const { db, input } = strictV2InitialFixture(path);
        publishAcceptedActorHistory(db, input);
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
        buildSync({
          entryPoints: [resolve('tests/db/strict-v2-admission-worker.ts')],
          outfile: script,
          bundle: true,
          platform: 'node',
          format: 'cjs',
          packages: 'external',
          logLevel: 'silent',
        });
        first = startWorker(script, [path, start, readyOne, 'request', '2', token]);
        second = startWorker(script, [
          path,
          start,
          readyTwo,
          sameRequest ? 'request' : 'other',
          '2',
          token,
        ]);
        await Promise.all([waitReady(readyOne, first.child), waitReady(readyTwo, second.child)]);
        writeFileSync(start, 'go');
        const results = await Promise.all([first.result, second.result]);
        expect(results.map((result) => result.code)).toEqual([0, 0]);
        const receipts = results.map((result) => JSON.parse(result.stdout));
        expect(receipts.map((result) => result.replayed).sort()).toEqual(
          sameRequest ? [false, true] : [false, false],
        );
        if (sameRequest) expect(receipts[0].receipt).toEqual(receipts[1].receipt);
        else
          expect(receipts.map((result) => result.receipt.code).sort()).toEqual([
            'admission_unavailable',
            'stale_preview',
          ]);
        const reopened = new Database(path);
        try {
          prepareStrictV2Writer(reopened);
          for (const { receipt } of receipts)
            expect(lookupStrictV2Admission(reopened, 'root', receipt.approval.requestId)).toEqual({
              status: 'recorded',
              receipt,
            });
          expect(
            reopened.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get(),
          ).toBe(sameRequest ? 1 : 2);
          expect(reopened.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(1);
        } finally {
          reopened.close();
        }
      } finally {
        first?.child.kill();
        second?.child.kill();
        if (first) await first.result;
        if (second) await second.result;
        rmSync(dir, { recursive: true, force: true });
      }
    }, 20000);
  }

  for (const secondCap of [2, 1]) {
    it(`serializes experimental stale refusals with second cap ${secondCap}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'lc-v2-rejected-race-'));
      const path = join(dir, 'test.db');
      const script = join(dir, 'worker.cjs');
      const start = join(dir, 'start');
      const readyOne = join(dir, 'ready-one');
      const readyTwo = join(dir, 'ready-two');
      let first: ReturnType<typeof startWorker> | undefined;
      let second: ReturnType<typeof startWorker> | undefined;
      try {
        const { db, input } = strictV2InitialFixture(path);
        publishAcceptedActorHistory(db, input);
        const before = counts(db);
        db.close();
        buildSync({
          entryPoints: [resolve('tests/db/strict-v2-admission-worker.ts')],
          outfile: script,
          bundle: true,
          platform: 'node',
          format: 'cjs',
          packages: 'external',
          logLevel: 'silent',
        });
        first = startWorker(script, [
          path,
          start,
          readyOne,
          'request',
          '2',
          'stale',
          'experimental',
        ]);
        second = startWorker(script, [
          path,
          start,
          readyTwo,
          'request',
          String(secondCap),
          'stale',
          'experimental',
        ]);
        await Promise.all([waitReady(readyOne, first.child), waitReady(readyTwo, second.child)]);
        writeFileSync(start, 'go');
        const results = await Promise.all([first.result, second.result]);
        const successes = results.filter((result) => result.code === 0);
        expect(successes).toHaveLength(secondCap === 2 ? 2 : 1);
        const receipts = successes.map((result) => JSON.parse(result.stdout));
        expect(receipts[0].receipt.code).toBe('stale_preview');
        if (secondCap === 2) {
          expect(receipts.map((result) => result.replayed).sort()).toEqual([false, true]);
          expect(receipts[0].receipt).toEqual(receipts[1].receipt);
        } else {
          expect(results.find((result) => result.code !== 0)?.stderr).toMatch(/approval conflict/);
        }
        const reopened = new Database(path);
        try {
          prepareStrictV2Writer(reopened);
          expect(counts(reopened)).toEqual([before[0] + 1, before[1], before[2]]);
          expect(lookupStrictV2Admission(reopened, 'root', 'request')).toEqual({
            status: 'recorded',
            receipt: receipts[0].receipt,
          });
          expect(reopened.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe(
            'errored',
          );
        } finally {
          reopened.close();
        }
      } finally {
        first?.child.kill();
        second?.child.kill();
        if (first) await first.result;
        if (second) await second.result;
        rmSync(dir, { recursive: true, force: true });
      }
    }, 20000);
  }
});
