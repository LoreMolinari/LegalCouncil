import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { buildSync } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { strictV2Fixture } from './strict-v2-fixture.js';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import { canonicalJson, canonicalJsonSha256 } from '../../src/db/strict-v2-canonical.js';
import {
  findExactStrictV2Decision,
  recordStrictV2Decision,
} from '../../src/db/strict-v2-decisions.js';

const approval = {
  version: 2 as const,
  rootId: 'root',
  requestId: 'req',
  previewToken: 'token',
  approvedCapUsd: 10,
  confirmCost: true as const,
  acknowledgeUncertainCharges: true as const,
};
interface Result {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}
function start(script: string, args: string[]): { child: ChildProcess; result: Promise<Result> } {
  const child = spawn(process.execPath, [script, ...args], {
    env: { ...process.env, NODE_PATH: resolve('node_modules') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr!.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const result = new Promise<Result>((resolveResult, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolveResult({ code, signal, stdout, stderr }));
  });
  return { child, result };
}
async function waitReady(path: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 8000;
  while (!existsSync(path)) {
    if (child.exitCode !== null || child.signalCode !== null || Date.now() > deadline)
      throw new Error(`worker did not lock (exit ${child.exitCode}, signal ${child.signalCode})`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
}

describe('provisional decision reconciliation across processes (not admission)', () => {
  it('requires the owned transaction and rolls back a failed decision write', () => {
    const db = strictV2Fixture();
    try {
      expect(() => findExactStrictV2Decision(db, approval)).toThrow(/strict immediate/);
      expect(() =>
        strictV2Write(db, () => {
          recordStrictV2Decision(db, {
            approval,
            decision: 'rejected',
            code: 'disabled',
            generation: null,
            decidedAt: 'first',
          });
          throw new Error('abort');
        }),
      ).toThrow(/abort/);
      expect(strictV2Write(db, () => findExactStrictV2Decision(db, approval))).toBeNull();
    } finally {
      db.close();
    }
  });

  it('refuses both a new acceptance and an unverified existing accepted row', () => {
    const db = strictV2Fixture();
    const decision = {
      approval,
      decision: 'accepted' as const,
      code: 'accepted',
      generation: 1,
      decidedAt: 'first',
    };
    try {
      expect(() => strictV2Write(db, () => recordStrictV2Decision(db, decision))).toThrow(
        /acceptance is disabled/,
      );
      // An old provisional row is not proof of an atomic reservation or an owned worker.
      db.prepare(
        `INSERT INTO strict_v2_resume_decisions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        approval.rootId,
        approval.requestId,
        Buffer.from(canonicalJson(approval)),
        canonicalJsonSha256(approval),
        decision.decision,
        decision.code,
        Buffer.from(canonicalJson(decision)),
        canonicalJsonSha256(decision),
        1,
        decision.decidedAt,
      );
      expect(() => strictV2Write(db, () => findExactStrictV2Decision(db, approval))).toThrow(
        /lacks verified admission provenance/,
      );
    } finally {
      db.close();
    }
  });

  for (const secondCap of [10, 9]) {
    it(`serializes same-ID requests with second cap ${secondCap} and reopens the first decision`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'lc-v2-decision-'));
      const path = join(dir, 'test.db');
      const script = join(dir, 'worker.cjs');
      const ready = join(dir, 'ready');
      const release = join(dir, 'release');
      const started = join(dir, 'started');
      let first: ReturnType<typeof start> | undefined;
      let second: ReturnType<typeof start> | undefined;
      try {
        const db = strictV2Fixture(path);
        db.pragma('journal_mode = WAL');
        db.close();
        buildSync({
          entryPoints: [resolve('tests/db/strict-v2-decision-process.ts')],
          outfile: script,
          bundle: true,
          platform: 'node',
          format: 'cjs',
          external: ['better-sqlite3'],
          logLevel: 'silent',
        });
        first = start(script, [path, ready, release, '10']);
        await waitReady(ready, first.child);
        second = start(script, [path, '-', '-', String(secondCap), started]);
        await waitReady(started, second.child);
        // The first process holds BEGIN IMMEDIATE; this request cannot commit ahead of it.
        await new Promise((resolveWait) => setTimeout(resolveWait, 150));
        expect(second.child.exitCode).toBeNull();
        expect(second.child.signalCode).toBeNull();
        writeFileSync(release, 'go');
        const [one, two] = await Promise.all([first.result, second.result]);
        expect(one.signal, one.stderr).toBeNull();
        expect(two.signal, two.stderr).toBeNull();
        expect(one.code, one.stderr).toBe(0);
        const original = JSON.parse(one.stdout) as { replayed: boolean; decision: unknown };
        expect(original.replayed).toBe(false);
        if (secondCap === 10) {
          expect(two.code, two.stderr).toBe(0);
          expect(JSON.parse(two.stdout)).toEqual({ replayed: true, decision: original.decision });
        } else {
          expect(two.code).toBe(1);
          expect(two.stderr).toMatch(/approval conflict/);
        }
        // Simulate a lost response: reopen after the commit and retry the original exact terms.
        const reopened = new Database(path);
        try {
          prepareStrictV2Writer(reopened);
          expect(
            strictV2Write(reopened, () => findExactStrictV2Decision(reopened, approval)),
          ).toEqual(original.decision);
          expect(
            reopened.prepare('SELECT count(*) AS n FROM strict_v2_resume_decisions').get(),
          ).toEqual({ n: 1 });
          expect(reopened.prepare('SELECT count(*) AS n FROM strict_v2_attempts').get()).toEqual({
            n: 1,
          });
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
