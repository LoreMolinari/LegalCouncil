import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { adaptVerifiedStrictV2GenerationHistory } from '../../src/db/strict-v2-adapter-generations.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import {
  settleStrictV2ConfiguredDirect,
  settleStrictV2OfflineMock,
} from '../../src/db/strict-v2-root-settlement.js';
import { readVerifiedStrictV2FinalSettlement } from '../../src/db/strict-v2-final-settlement.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { verifyStrictV2FinalSettlement } from '../../src/engine/strict-validator-v2-settlement.js';
import { strictV2Decode, strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import type { StrictV2JournalEntry } from '../../src/types/strict-v2-history.js';
import { validDirectSettlementCosts } from '../../src/types/strict-v2-settlement-cost.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const script = fileURLToPath(new URL('./strict-v2-direct-settlement-worker.ts', import.meta.url));
const generations = { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory };

describe('direct-provider settlement', () => {
  it.each(['complete', 'unresolved', 'undrained', 'nonterminal'] as const)(
    'replays an exited worker with %s evidence',
    (mode) => {
      const directory = mkdtempSync(join(tmpdir(), 'strict-direct-settlement-'));
      const path = join(directory, 'history.sqlite');
      let db: Database.Database | undefined;
      try {
        const worker = spawnSync(process.execPath, [viteNode, script, path, mode], {
          encoding: 'utf8',
          timeout: 15000,
        });
        expect(worker.status, worker.stderr).toBe(0);
        if (!worker.pid) throw new Error('Missing worker PID');
        const lease = {
          rootId: 'root',
          generation: 1,
          workerPid: worker.pid,
          processIdentity: 'test-process',
          handshakeNonceId: 'nonce',
        };
        db = new Database(path);
        prepareStrictV2Writer(db);
        expect(() => settleStrictV2OfflineMock(db!, lease, generations)).toThrow();
        expect(() => settleStrictV2ConfiguredDirect(db!, lease, generations, 'wrong')).toThrow();
        expect(sumRunningCaps(db)).toBe(2);
        if (mode !== 'complete') {
          expect(() =>
            settleStrictV2ConfiguredDirect(db!, lease, generations, 'account:1'),
          ).toThrow();
          expect(sumRunningCaps(db)).toBe(2);
          return;
        }
        const spend = db.prepare('SELECT cost_usd FROM cost_events').pluck().get() as number;
        expect(spend).toBeGreaterThan(0);
        const { history } = adaptVerifiedStrictV2GenerationHistory(
          db,
          'root',
          {
            engineRevision: 'strict-worker-v1',
            pricingVersion: 'token-v1',
            credentialScope: 'account:1',
          },
          generations,
        );
        expect(validDirectSettlementCosts(history)).toBe(true);
        const dispatchIndex = history.journal.findIndex(
          (bytes) => (strictV2Decode(bytes) as StrictV2JournalEntry).event.type === 'dispatch',
        );
        const dispatch = strictV2Decode(history.journal[dispatchIndex]) as StrictV2JournalEntry;
        if (dispatch.event.type !== 'dispatch' || !dispatch.event.bound)
          throw new Error('Missing dispatch bound');
        const missingBound = structuredClone(history);
        delete dispatch.event.bound;
        missingBound.journal[dispatchIndex] = strictV2Encode(dispatch);
        expect(validDirectSettlementCosts(missingBound)).toBe(false);
        const excessiveCost = structuredClone(history);
        excessiveCost.costs[0].costUsd = 0.100001;
        expect(validDirectSettlementCosts(excessiveCost)).toBe(false);
        const excessiveTokens = structuredClone(history);
        excessiveTokens.costs[0].inputTokens = 1001;
        expect(validDirectSettlementCosts(excessiveTokens)).toBe(false);
        db.prepare('UPDATE cost_events SET cost_usd = ?').run(spend + 0.01);
        expect(() =>
          settleStrictV2ConfiguredDirect(db!, lease, generations, 'account:1'),
        ).toThrow();
        expect(sumRunningCaps(db)).toBe(2);
        db.prepare('UPDATE cost_events SET cost_usd = ?').run(spend);
        db.exec(`CREATE TRIGGER reject_direct_settlement BEFORE UPDATE OF status ON runs
          WHEN NEW.id = 'root' AND NEW.status = 'completed'
          BEGIN SELECT RAISE(ABORT, 'settlement fault'); END`);
        expect(() =>
          settleStrictV2ConfiguredDirect(db!, lease, generations, 'account:1'),
        ).toThrow();
        expect(sumRunningCaps(db)).toBe(2);
        expect(db.prepare('SELECT COUNT(*) FROM strict_v2_final_settlements').pluck().get()).toBe(
          0,
        );
        expect(db.prepare("SELECT status FROM runs WHERE id = 'child'").pluck().get()).toBe(
          'running',
        );
        db.exec('DROP TRIGGER reject_direct_settlement');
        expect(settleStrictV2ConfiguredDirect(db, lease, generations, 'account:1')).toEqual({
          status: 'completed',
          spendUsd: spend,
        });
        expect(sumRunningCaps(db)).toBe(0);
        expect(
          readVerifiedStrictV2FinalSettlement(
            db,
            'root',
            generations,
            verifyStrictV2FinalSettlement,
            'account:1',
          ),
        ).toMatchObject({ status: 'completed', spendUsd: spend });
        expect(() =>
          readVerifiedStrictV2FinalSettlement(
            db!,
            'root',
            generations,
            verifyStrictV2FinalSettlement,
            'wrong',
          ),
        ).toThrow();
        expect(() =>
          settleStrictV2ConfiguredDirect(db!, lease, generations, 'account:1'),
        ).toThrow();
      } finally {
        db?.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    20000,
  );
});
