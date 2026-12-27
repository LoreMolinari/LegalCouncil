import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  decodeStrictApprovalTerms,
  encodeStrictApprovalTerms,
  matchesStrictApprovalTerms,
  insertStrictAdmission,
  insertStrictAdmissionRejected,
  getStrictAdmission,
  getStrictAdmissionAndMatch,
} from '../../src/db/strict-approval-terms.js';
import { applyMigrations } from '../../src/db/migrations.js';
import { canonicalJson, canonicalJsonSha256 } from '../../src/db/strict-integrity.js';
import type { ResumeApproval } from '../../src/types/run-resume.js';
import { insertUnprovenDecision } from '../helpers/unproven-decision.js';

let db: Database.Database;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lc-approval-terms-'));
  db = new Database(join(dir, 'test.sqlite'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  applyMigrations(db);
  const snapshotSha = createHash('sha256')
    .update(Buffer.from([0]))
    .digest('hex');
  db.exec(`
    INSERT INTO cases (id, procedure_type, role, proceeding_start_date)
      VALUES ('case', 'civil', 'a', '2025-01-01');
    INSERT INTO runs (id, case_id, parent_run_id, status, cost_cap_usd)
      VALUES ('root', 'case', NULL, 'errored', 10);
    INSERT INTO strict_v2_roots
      (root_id, protocol_version, engine_revision, launch_origin,
       snapshot_bytes, snapshot_sha256, full_cap, root_revision)
      VALUES ('root', 2, 'strict-launch-v1', 'strict_initial_launch',
       X'00', '${snapshotSha}', 10.0, 0);
    INSERT INTO strict_v2_attempts
      (root_id, generation, worker_pid, process_identity, handshake_nonce_id, state, started_at)
      VALUES ('root', 1, 1, 'test-process', 'test-nonce', 'active', '2025-01-01T00:00:00Z');
  `);
});
afterEach(() => {
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

const approval: ResumeApproval = {
  requestId: 'request-1',
  previewToken: 'preview-1',
  approvedCapUsd: 5,
  confirmCost: true,
  acknowledgeUncertainCharges: true,
};

describe('strict approval term binding', () => {
  it('round-trips all terms and accepts the same payload independent of key order', () => {
    const encoded = encodeStrictApprovalTerms('root', approval);
    expect(decodeStrictApprovalTerms(encoded.json, encoded.sha256)).toEqual({
      rootId: 'root',
      approval,
    });
    const reordered: ResumeApproval = {
      acknowledgeUncertainCharges: true,
      confirmCost: true,
      approvedCapUsd: 5,
      previewToken: 'preview-1',
      requestId: 'request-1',
    };
    expect(matchesStrictApprovalTerms(encoded.json, encoded.sha256, 'root', reordered)).toBe(true);
  });

  it('refuses a different root, request, preview, cap or either confirmation', () => {
    const encoded = encodeStrictApprovalTerms('root', approval);
    expect(matchesStrictApprovalTerms(encoded.json, encoded.sha256, 'root-2', approval)).toBe(
      false,
    );
    for (const changed of [
      { ...approval, requestId: 'request-2' },
      { ...approval, previewToken: 'preview-2' },
      { ...approval, approvedCapUsd: 6 },
      { ...approval, confirmCost: false },
      { ...approval, acknowledgeUncertainCharges: false },
    ]) {
      expect(
        matchesStrictApprovalTerms(encoded.json, encoded.sha256, 'root', changed as ResumeApproval),
      ).toBe(false);
    }
  });

  it('refuses damaged, noncanonical, malformed or incomplete stored records even if rehashed', () => {
    const encoded = encodeStrictApprovalTerms('root', approval);
    expect(() => decodeStrictApprovalTerms(encoded.json, '0'.repeat(64))).toThrow();
    const noncanonical = ` ${encoded.json}`;
    expect(() =>
      decodeStrictApprovalTerms(
        noncanonical,
        createHash('sha256').update(noncanonical).digest('hex'),
      ),
    ).toThrow();
    for (const invalid of [
      { rootId: 'root', approval: { ...approval, approvedCapUsd: 0 } },
      { rootId: 'root', approval: { ...approval, requestId: '' } },
      { rootId: 'root', approval: { ...approval, previewToken: ' a' } },
      { rootId: 'root', approval: { ...approval, extra: 'not approved' } },
      { rootId: 'root', approval: { ...approval, confirmCost: false } },
    ]) {
      expect(() =>
        decodeStrictApprovalTerms(canonicalJson(invalid), canonicalJsonSha256(invalid)),
      ).toThrow();
    }
  });

  it('refuses unsafe runtime values rather than normalizing them into approval terms', () => {
    expect(() => encodeStrictApprovalTerms('root\0x', approval)).toThrow();
    expect(() =>
      encodeStrictApprovalTerms('root', { ...approval, approvedCapUsd: Infinity }),
    ).toThrow();
    const withGetter = Object.defineProperty({ ...approval }, 'requestId', {
      get: () => 'r',
      enumerable: true,
    });
    expect(() => encodeStrictApprovalTerms('root', withGetter)).toThrow();
  });
});

describe('quarantined prototype admission', () => {
  it('cannot write accepted or rejected decisions inside or outside a transaction', () => {
    const encoded = encodeStrictApprovalTerms('root', approval);
    const attempts = () => {
      expect(() =>
        insertStrictAdmission(
          db,
          'root',
          approval.requestId,
          encoded.json,
          encoded.sha256,
          'scope',
          1,
        ),
      ).toThrow(/disabled/);
      expect(() =>
        insertStrictAdmission(db, 'root', 'different-id', encoded.json, encoded.sha256, '', 1),
      ).toThrow(/disabled/);
      expect(() =>
        insertStrictAdmissionRejected(db, 'root', approval.requestId, 'budget_exceeded', '{}'),
      ).toThrow(/disabled/);
    };
    const before = db.prepare('SELECT total_changes()').pluck().get();
    attempts();
    db.transaction(attempts).immediate();
    expect(db.prepare('SELECT total_changes()').pluck().get()).toBe(before);
    expect(db.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get()).toBe(0);
  });

  it.each(['accepted', 'rejected'] as const)(
    'never presents an unproven %s row as a decision',
    (decision) => {
      insertUnprovenDecision(db, approval, decision);
      const before = db.prepare('SELECT total_changes()').pluck().get();
      expect(() => getStrictAdmission(db, 'root', approval.requestId)).toThrow(/disabled/);
      expect(() => getStrictAdmissionAndMatch(db, 'root', approval.requestId, approval)).toThrow(
        /disabled/,
      );
      expect(() =>
        getStrictAdmissionAndMatch(db, 'root', approval.requestId, {
          ...approval,
          approvedCapUsd: 6,
        }),
      ).toThrow(/disabled/);
      expect(() => getStrictAdmission(db, 'root', 'missing')).toThrow(/disabled/);
      expect(db.prepare('SELECT total_changes()').pluck().get()).toBe(before);
    },
  );
});
