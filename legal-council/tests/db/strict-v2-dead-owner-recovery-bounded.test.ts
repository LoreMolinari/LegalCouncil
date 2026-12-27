import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import {
  observeStrictV2DeadOwner,
  recoverStrictV2DeadOwner,
} from '../../src/db/strict-v2-dead-owner-recovery.js';
import { readStrictV2DeadOwnerUncertainty } from '../../src/db/strict-v2-dead-owner-uncertainty.js';
import { strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import { restoreStrictV2Protections } from './strict-v2-test-protections.js';

const workerPath = fileURLToPath(
  new URL('./strict-v2-dead-owner-recovery-bounded-worker.ts', import.meta.url),
);
const viteNodePath = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);

function rewriteDispatch(db: Database.Database, receipt: unknown): void {
  const row = db
    .prepare("SELECT arguments_bytes FROM strict_v2_journal WHERE operation_type = 'call_dispatch'")
    .get() as { arguments_bytes: Buffer };
  const envelope = JSON.parse(row.arguments_bytes.toString());
  envelope.arguments.receipt = receipt;
  const encodedReceipt = strictV2Encode(receipt);
  const encodedEnvelope = strictV2Encode(envelope);
  db.exec(`
    DROP TRIGGER strict_v2_call_receipts_no_update;
    DROP TRIGGER strict_v2_journal_no_update;
    DROP TRIGGER strict_v2_operation_receipts_no_update;
  `);
  db.prepare(
    "UPDATE strict_v2_call_receipts SET receipt_bytes = ?, receipt_sha256 = ? WHERE phase = 'dispatch'",
  ).run(Buffer.from(encodedReceipt.json), encodedReceipt.sha256);
  db.prepare(
    "UPDATE strict_v2_journal SET arguments_bytes = ?, arguments_sha256 = ? WHERE operation_type = 'call_dispatch'",
  ).run(Buffer.from(encodedEnvelope.json), encodedEnvelope.sha256);
  db.prepare(
    "UPDATE strict_v2_operation_receipts SET arguments_bytes = ?, arguments_sha256 = ? WHERE kind = 'call_dispatch'",
  ).run(Buffer.from(encodedEnvelope.json), encodedEnvelope.sha256);
  restoreStrictV2Protections(db, [
    'strict_v2_call_receipts_no_update',
    'strict_v2_journal_no_update',
    'strict_v2_operation_receipts_no_update',
  ]);
}

function evidence(db: Database.Database): string {
  return JSON.stringify(
    [
      'runs',
      'strict_v2_roots',
      'strict_v2_attempts',
      'strict_v2_checkpoints',
      'strict_v2_journal',
      'strict_v2_operation_receipts',
      'strict_v2_call_receipts',
      'cost_events',
    ].map((table) => db.prepare(`SELECT * FROM ${table}`).all()),
  );
}

describe('bounded dead-owner dispatch uncertainty', () => {
  it.each(['direct', 'proxy'] as const)(
    'preserves %s dispatch uncertainty and rejects rehashed malformed bounds after a crash',
    async (kind) => {
      const directory = mkdtempSync(join(tmpdir(), 'strict-v2-bounded-crash-'));
      const path = join(directory, 'history.db');
      const child = spawn(process.execPath, [viteNodePath, workerPath, path, kind]);
      let db: Database.Database | undefined;
      try {
        const [chunk] = await once(child.stdout, 'data');
        expect(String(chunk)).toContain('ready');
        db = new Database(path);
        prepareStrictV2Writer(db);
        const observed = observeStrictV2DeadOwner(db, 'root');
        expect(observed).not.toBeNull();
        expect(recoverStrictV2DeadOwner(db, observed!)).toBe(false);
        const exit = once(child, 'exit');
        expect(child.kill('SIGKILL')).toBe(true);
        expect(await exit).toEqual([null, 'SIGKILL']);
        expect(recoverStrictV2DeadOwner(db, observed!)).toBe(true);
        db.close();
        db = new Database(path);
        const expectedBound =
          kind === 'direct'
            ? {
                version: 'strict-dispatch-bound-v1',
                bodySha256: 'a'.repeat(64),
                requestBytes: 123,
                costUpperBoundUsd: 0.1,
              }
            : {
                version: 'strict-dispatch-proxy-estimate-v1',
                bodySha256: 'a'.repeat(64),
                requestBytes: 123,
                proxyCostEstimateUsd: 0.1,
              };
        const stored = db.prepare('SELECT receipt_bytes FROM strict_v2_call_receipts').get() as {
          receipt_bytes: Buffer;
        };
        expect(JSON.parse(stored.receipt_bytes.toString())).toEqual({ bound: expectedBound });
        const before = evidence(db);
        expect(readStrictV2DeadOwnerUncertainty(db, 'root')).toEqual([
          { childId: 'child', turnOrdinal: 1, actorIndex: 0, callId: 'call', source: 'dispatch' },
        ]);
        expect(evidence(db)).toBe(before);
        expect(sumRunningCaps(db)).toBe(2);
        expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(0);
        expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('orphaned');

        const malformedBounds = [
          { ...expectedBound, bodySha256: 'invalid' },
          { ...expectedBound, requestBytes: 0 },
          {
            ...expectedBound,
            [kind === 'direct' ? 'costUpperBoundUsd' : 'proxyCostEstimateUsd']: -1,
          },
        ];
        db.close();
        db = undefined;
        for (const [index, malformed] of malformedBounds.entries()) {
          const corruptPath = join(directory, `corrupt-${index}.db`);
          copyFileSync(path, corruptPath);
          const corruptDb = new Database(corruptPath);
          try {
            rewriteDispatch(corruptDb, { bound: malformed });
            const corrupted = evidence(corruptDb);
            expect(() => readStrictV2DeadOwnerUncertainty(corruptDb, 'root')).toThrow(
              'Invalid strict v2 dispatch receipt',
            );
            expect(evidence(corruptDb)).toBe(corrupted);
            expect(sumRunningCaps(corruptDb)).toBe(2);
          } finally {
            corruptDb.close();
          }
        }
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          const exit = once(child, 'exit');
          child.kill('SIGKILL');
          await exit;
        }
        if (db?.open) db.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    25000,
  );
});
