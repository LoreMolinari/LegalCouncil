import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  admitExperimentalStrictV2,
  decideStrictV2Admission,
} from '../../src/db/strict-v2-admission.js';
import {
  inspectStrictV2AcceptedEvidence,
  lookupStrictV2AcceptedProvenance,
  reconcileStrictV2AcceptedEvidence,
} from '../../src/db/strict-v2-accepted-provenance.js';
import { canonicalJson, canonicalJsonSha256 } from '../../src/db/strict-v2-canonical.js';
import { insertExperimentalReceipt } from '../../src/db/strict-v2-admission-schema.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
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

const compatibility = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};

function experimentalAcceptance(path?: string) {
  const fixture = strictV2InitialFixture(path);
  publishAcceptedActorHistory(fixture.db, fixture.input);
  const preview = previewStrictV2(
    fixture.db,
    'root',
    compatibility,
    validateStrictV2History,
    readStrictV2AdmissionBudget,
  );
  const result = admitExperimentalStrictV2(
    fixture.db,
    { ...approval, previewToken: preview.previewToken, approvedCapUsd: 2 },
    {
      compatibility,
      validate: validateStrictV2History,
      generations: { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
      owner: { processIdentity: 'untrusted-owner', handshakeNonceId: 'untrusted-nonce' },
      operationId: 'resume-2',
    },
    readStrictV2AdmissionBudget,
  );
  return { ...fixture, receipt: result.receipt };
}

describe('strict v2 accepted provenance boundary', () => {
  it('reconciles exact terms against consistent evidence after reopening the database', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-accepted-reconciliation-'));
    const path = join(directory, 'history.sqlite');
    const { db, receipt } = experimentalAcceptance(path);
    db.close();
    const reader = new Database(path, { fileMustExist: true, readonly: true });
    try {
      expect(reconcileStrictV2AcceptedEvidence(reader, receipt.approval)).toEqual({
        status: 'consistent_unverified',
        admissionAllowed: false,
        receipt,
      });
      expect(
        reconcileStrictV2AcceptedEvidence(reader, { ...receipt.approval, previewToken: 'other' }),
      ).toEqual({ status: 'unverified_mismatch', admissionAllowed: false });
      expect(
        reconcileStrictV2AcceptedEvidence(reader, { ...receipt.approval, requestId: 'other' }),
      ).toEqual({ status: 'pending_or_unknown', admissionAllowed: false });
    } finally {
      reader.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('reconciles committed evidence from a separate process', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-accepted-process-'));
    const path = join(directory, 'history.sqlite');
    const { db, receipt } = experimentalAcceptance(path);
    db.close();
    try {
      const worker = fileURLToPath(
        new URL('./strict-v2-accepted-lookup-worker.ts', import.meta.url),
      );
      const viteNode = fileURLToPath(
        new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
      );
      const result = spawnSync(
        process.execPath,
        [viteNode, worker, path, JSON.stringify(receipt.approval)],
        {
          encoding: 'utf8',
          timeout: 10000,
        },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        status: 'consistent_unverified',
        admissionAllowed: false,
        receipt,
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not disclose a rejected receipt and rejects invalid or nested lookups', () => {
    const db = strictV2Fixture();
    try {
      decideStrictV2Admission(db, approval);
      expect(reconcileStrictV2AcceptedEvidence(db, approval)).toEqual({
        status: 'rejected_unverified',
        admissionAllowed: false,
      });
      expect(() =>
        reconcileStrictV2AcceptedEvidence(db, { ...approval, approvedCapUsd: -1 }),
      ).toThrow(/Invalid strict v2 approval/);
      db.transaction(() => {
        expect(() => reconcileStrictV2AcceptedEvidence(db, approval)).toThrow(/cannot nest/);
      })();
    } finally {
      db.close();
    }
  });

  it('keeps an uncommitted accepted decision unknown and rejects an incomplete committed receipt', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-accepted-inflight-'));
    const path = join(directory, 'history.sqlite');
    const writer = strictV2Fixture(path);
    writer.pragma('journal_mode = WAL');
    const reader = new Database(path, { fileMustExist: true, readonly: true });
    try {
      writer.exec('BEGIN IMMEDIATE');
      insertExperimentalReceipt(writer, {
        approval,
        decision: 'accepted',
        code: 'accepted',
        generation: 1,
        decidedAt: 'now',
      });
      expect(reconcileStrictV2AcceptedEvidence(reader, approval)).toEqual({
        status: 'pending_or_unknown',
        admissionAllowed: false,
      });
      writer.exec('COMMIT');
      expect(() => reconcileStrictV2AcceptedEvidence(reader, approval)).toThrow();
    } finally {
      if (writer.inTransaction) writer.exec('ROLLBACK');
      reader.close();
      writer.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not expose rejected receipts and treats missing requests as unknown', () => {
    const db = strictV2Fixture();
    try {
      expect(lookupStrictV2AcceptedProvenance(db, 'root', 'request')).toEqual({
        status: 'pending_or_unknown',
      });
      decideStrictV2Admission(db, approval);
      expect(lookupStrictV2AcceptedProvenance(db, 'root', 'request')).toEqual({
        status: 'rejected_unverified',
      });
    } finally {
      db.close();
    }
  });

  it('does not expose experimental rejection details as authoritative', () => {
    const db = strictV2Fixture();
    try {
      const receipt = {
        approval,
        decision: 'rejected',
        code: 'budget_exceeded',
        generation: null,
        decidedAt: 'now',
      };
      db.prepare(
        `INSERT INTO strict_v2_resume_decisions
         (root_id, request_id, approval_bytes, approval_sha256, decision, code,
          receipt_bytes, receipt_sha256, generation, decided_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      expect(lookupStrictV2AcceptedProvenance(db, 'root', 'request')).toEqual({
        status: 'rejected_unverified',
      });
    } finally {
      db.close();
    }
  });

  it('does not expose even a self-consistent accepted receipt as authenticated', () => {
    const db = strictV2Fixture();
    try {
      const receipt = {
        approval,
        decision: 'accepted',
        code: 'accepted',
        generation: 1,
        decidedAt: 'now',
      };
      db.prepare(
        `INSERT INTO strict_v2_resume_decisions
         (root_id, request_id, approval_bytes, approval_sha256, decision, code,
          receipt_bytes, receipt_sha256, generation, decided_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      expect(lookupStrictV2AcceptedProvenance(db, 'root', 'request')).toEqual({
        status: 'accepted_unverified',
      });
    } finally {
      db.close();
    }
  });

  it('fails closed on schema damage and nested reads', () => {
    const db = strictV2Fixture();
    try {
      db.transaction(() => {
        expect(() => lookupStrictV2AcceptedProvenance(db, 'root', 'request')).toThrow(
          /cannot run inside another transaction/,
        );
      })();
      db.exec('DROP TRIGGER strict_v2_decision_no_replace');
      expect(() => lookupStrictV2AcceptedProvenance(db, 'root', 'request')).toThrow(
        /schema unavailable or invalid/,
      );
    } finally {
      db.close();
    }
  });

  it.each([
    ['STRICT_V2_RESUME_DECISIONS', 'table'],
    ['strict_v2_journal', 'view'],
    ['runs', 'table'],
    ['cost_events', 'table'],
    ['transcripts', 'view'],
    ['run_outcomes', 'table'],
  ])('rejects a temporary %s %s that shadows main evidence', (name, kind) => {
    const { db, receipt } = experimentalAcceptance();
    try {
      if (kind === 'table') db.exec(`CREATE TEMP TABLE ${name} AS SELECT * FROM main.${name}`);
      else db.exec(`CREATE TEMP VIEW ${name} AS SELECT * FROM main.${name}`);
      expect(() => lookupStrictV2AcceptedProvenance(db, 'root', 'request')).toThrow(/shadowed/);
      expect(() => reconcileStrictV2AcceptedEvidence(db, receipt.approval)).toThrow(/shadowed/);
      expect(() =>
        strictV2Write(db, () => inspectStrictV2AcceptedEvidence(db, 'root', 'request')),
      ).toThrow(/shadowed/);
    } finally {
      db.close();
    }
  });

  it('allows unrelated temporary tables during diagnostic reconciliation', () => {
    const { db, receipt } = experimentalAcceptance();
    try {
      db.exec('CREATE TEMP TABLE unrelated_evidence (id TEXT)');
      expect(reconcileStrictV2AcceptedEvidence(db, receipt.approval)).toEqual({
        status: 'consistent_unverified',
        admissionAllowed: false,
        receipt,
      });
    } finally {
      db.close();
    }
  });

  it('checks accepted evidence only under an owned immediate transaction without authorizing it', () => {
    const { db, receipt } = experimentalAcceptance();
    try {
      expect(receipt.decision).toBe('accepted');
      expect(() => inspectStrictV2AcceptedEvidence(db, 'root', 'request')).toThrow(
        /strict immediate transaction/,
      );
      db.transaction(() => {
        expect(() => inspectStrictV2AcceptedEvidence(db, 'root', 'request')).toThrow(
          /strict immediate transaction/,
        );
      }).immediate();
      expect(
        strictV2Write(db, () => inspectStrictV2AcceptedEvidence(db, 'root', 'request')),
      ).toEqual({
        status: 'consistent_unverified',
        admissionAllowed: false,
        receipt,
      });
      expect(lookupStrictV2AcceptedProvenance(db, 'root', 'request')).toEqual({
        status: 'accepted_unverified',
      });
    } finally {
      db.close();
    }
  });

  it('rejects absent and rejected decisions, forged acceptance, and damaged protections', () => {
    const db = strictV2Fixture();
    try {
      expect(() =>
        strictV2Write(db, () => inspectStrictV2AcceptedEvidence(db, 'root', 'request')),
      ).toThrow(/accepted evidence unavailable/);
      decideStrictV2Admission(db, approval);
      expect(() =>
        strictV2Write(db, () => inspectStrictV2AcceptedEvidence(db, 'root', 'request')),
      ).toThrow(/accepted evidence unavailable/);
      db.exec('DROP TRIGGER strict_v2_decision_no_replace');
      expect(() =>
        strictV2Write(db, () => inspectStrictV2AcceptedEvidence(db, 'root', 'request')),
      ).toThrow(/schema unavailable or invalid/);
    } finally {
      db.close();
    }
    const { db: accepted } = experimentalAcceptance();
    try {
      const trigger = accepted
        .prepare(
          "SELECT sql FROM sqlite_master WHERE name = 'strict_v2_attempt_identity_immutable'",
        )
        .pluck()
        .get() as string;
      accepted.exec('DROP TRIGGER strict_v2_attempt_identity_immutable');
      accepted
        .prepare("UPDATE strict_v2_attempts SET started_at = 'forged' WHERE generation = 2")
        .run();
      accepted.exec(trigger);
      expect(() =>
        strictV2Write(accepted, () => inspectStrictV2AcceptedEvidence(accepted, 'root', 'request')),
      ).toThrow(/accepted attempt/);
    } finally {
      accepted.close();
    }
  });

  it('rejects a forged resume envelope even when its hash and protections are restored', () => {
    const { db, receipt } = experimentalAcceptance();
    try {
      const trigger = db
        .prepare("SELECT sql FROM sqlite_master WHERE name = 'strict_v2_journal_no_update'")
        .pluck()
        .get() as string;
      const row = db
        .prepare("SELECT arguments_bytes FROM strict_v2_journal WHERE operation_type = 'resume'")
        .get() as { arguments_bytes: Buffer };
      const envelope = JSON.parse(row.arguments_bytes.toString()) as {
        arguments: { previewToken: string };
      };
      envelope.arguments.previewToken = 'forged';
      db.exec('DROP TRIGGER strict_v2_journal_no_update');
      db.prepare(
        "UPDATE strict_v2_journal SET arguments_bytes = ?, arguments_sha256 = ? WHERE operation_type = 'resume'",
      ).run(Buffer.from(canonicalJson(envelope)), canonicalJsonSha256(envelope));
      db.exec(trigger);
      expect(() =>
        strictV2Write(db, () => inspectStrictV2AcceptedEvidence(db, 'root', 'request')),
      ).toThrow();
      expect(() => reconcileStrictV2AcceptedEvidence(db, receipt.approval)).toThrow();
    } finally {
      db.close();
    }
  });
});
