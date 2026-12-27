import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { revertVersion16 } from './strict-v2-migration-fixture.js';
import {
  inspectStrictV2AtomicAcceptedReceipt,
  STRICT_V2_ACCEPTED_RECEIPT_SQL,
  writeStrictV2AcceptedReceipt,
} from '../../src/db/strict-v2-accepted-receipt.js';
import { insertExperimentalReceipt } from '../../src/db/strict-v2-admission-schema.js';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import { applyMigrations } from '../../src/db/migrations.js';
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
const receipt = {
  approval,
  decision: 'accepted' as const,
  code: 'accepted',
  generation: 2,
  decidedAt: 'now',
};

const compatibility = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};
const inputs = {
  compatibility,
  validate: validateStrictV2History,
  generations: { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
  owner: { processIdentity: 'experimental-owner', handshakeNonceId: 'experimental-nonce' },
  operationId: 'experimental-resume',
};

function ready(path: string) {
  const fixture = strictV2InitialFixture(path);
  publishAcceptedActorHistory(fixture.db, fixture.input);
  return {
    ...fixture,
    terms: {
      ...approval,
      approvedCapUsd: 2,
      previewToken: previewStrictV2(
        fixture.db,
        'root',
        compatibility,
        validateStrictV2History,
        readStrictV2AdmissionBudget,
      ).previewToken,
    },
  };
}

function snapshot(db: Database.Database) {
  return {
    run: db
      .prepare("SELECT status, owner_pid, heartbeat_at, cost_cap_usd FROM runs WHERE id = 'root'")
      .get(),
    root: db
      .prepare(
        "SELECT active_generation, root_revision FROM strict_v2_roots WHERE root_id = 'root'",
      )
      .get(),
    attempts: db.prepare('SELECT * FROM strict_v2_attempts ORDER BY generation').all(),
    journal: db.prepare('SELECT * FROM strict_v2_journal ORDER BY root_revision').all(),
    operations: db
      .prepare('SELECT * FROM strict_v2_operation_receipts ORDER BY operation_id')
      .all(),
    decisions: db.prepare('SELECT * FROM strict_v2_resume_decisions').all(),
    markers: db.prepare('SELECT * FROM strict_v2_accepted_provenance').all(),
  };
}

describe('strict v2 accepted receipt boundary', () => {
  it('requires an owned transaction and fails closed without the migration', () => {
    const db = strictV2Fixture();
    try {
      expect(() => writeStrictV2AcceptedReceipt(db, approval, () => receipt)).toThrow(
        /strict immediate transaction/,
      );
      db.exec(
        'DROP TABLE strict_v2_accepted_provenance; DELETE FROM _migrations WHERE version = 14',
      );
      expect(() =>
        strictV2Write(db, () => writeStrictV2AcceptedReceipt(db, approval, () => receipt)),
      ).toThrow(/schema unavailable/);
      expect(() => inspectStrictV2AtomicAcceptedReceipt(db, approval)).toThrow(
        /schema unavailable/,
      );
    } finally {
      db.close();
    }
  });

  it('does not backfill an old decision, including a matching experimental acceptance', () => {
    const db = strictV2Fixture();
    try {
      insertExperimentalReceipt(db, { ...receipt, generation: 1 });
      expect(inspectStrictV2AtomicAcceptedReceipt(db, approval)).toEqual({
        status: 'unverified',
        admissionAllowed: false,
      });
      expect(
        inspectStrictV2AtomicAcceptedReceipt(db, { ...approval, previewToken: 'other' }),
      ).toEqual({ status: 'unverified', admissionAllowed: false });
      expect(() =>
        strictV2Write(db, () => writeStrictV2AcceptedReceipt(db, approval, () => receipt)),
      ).toThrow(/cannot backfill/);
      expect(db.prepare('SELECT COUNT(*) AS n FROM strict_v2_accepted_provenance').get()).toEqual({
        n: 0,
      });
    } finally {
      db.close();
    }
  });

  it('rolls back a receipt and all other admission writes on invalid evidence', () => {
    const db = strictV2Fixture();
    try {
      expect(() =>
        strictV2Write(db, () =>
          writeStrictV2AcceptedReceipt(db, approval, () => {
            db.prepare("UPDATE runs SET status = 'running' WHERE id = 'root'").run();
            db.prepare(
              `INSERT INTO strict_v2_attempts
               VALUES ('root', 2, ?, 'owner', 'nonce', 'drained', 'now', 'now')`,
            ).run(process.pid);
            insertExperimentalReceipt(db, receipt);
            return receipt;
          }),
        ),
      ).toThrow();
      expect(db.prepare('SELECT COUNT(*) AS n FROM strict_v2_resume_decisions').get()).toEqual({
        n: 0,
      });
      expect(db.prepare('SELECT COUNT(*) AS n FROM strict_v2_attempts').get()).toEqual({ n: 1 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM strict_v2_accepted_provenance').get()).toEqual({
        n: 0,
      });
    } finally {
      db.close();
    }
  });

  it('rejects altered protections and preserves unknown request semantics', () => {
    const db = strictV2Fixture();
    try {
      expect(inspectStrictV2AtomicAcceptedReceipt(db, approval)).toEqual({
        status: 'pending_or_unknown',
        admissionAllowed: false,
      });
      db.exec('DROP TRIGGER strict_v2_accepted_provenance_no_replace');
      expect(() => inspectStrictV2AtomicAcceptedReceipt(db, approval)).toThrow(
        /schema unavailable/,
      );
    } finally {
      db.close();
    }
  });

  it('commits full-cap reservation and marker, replays without writes, and reconciles after reopen', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-accepted-atomic-'));
    const path = join(directory, 'history.db');
    const { db, terms } = ready(path);
    try {
      expect(inspectStrictV2AtomicAcceptedReceipt(db, terms)).toEqual({
        status: 'pending_or_unknown',
        admissionAllowed: false,
      });
      const result = admitExperimentalStrictV2(db, terms, inputs, readStrictV2AdmissionBudget);
      expect(result).toMatchObject({
        replayed: false,
        receipt: { decision: 'accepted', generation: 2 },
      });
      expect(db.prepare("SELECT status, cost_cap_usd FROM runs WHERE id = 'root'").get()).toEqual({
        status: 'running',
        cost_cap_usd: 2,
      });
      expect(inspectStrictV2AtomicAcceptedReceipt(db, terms)).toEqual({
        status: 'atomic_local_receipt',
        admissionAllowed: false,
        receipt: result.receipt,
      });
      const committed = snapshot(db);
      expect(admitExperimentalStrictV2(db, terms, inputs, readStrictV2AdmissionBudget)).toEqual({
        replayed: true,
        receipt: result.receipt,
      });
      expect(snapshot(db)).toEqual(committed);
      expect(() =>
        admitExperimentalStrictV2(
          db,
          { ...terms, approvedCapUsd: 1 },
          inputs,
          readStrictV2AdmissionBudget,
        ),
      ).toThrow(/approval conflict/);
      db.close();
      const reopened = new Database(path);
      try {
        prepareStrictV2Writer(reopened);
        expect(applyMigrations(reopened)).toMatchObject({ applied: false, version: 19 });
        expect(inspectStrictV2AtomicAcceptedReceipt(reopened, terms)).toEqual({
          status: 'atomic_local_receipt',
          admissionAllowed: false,
          receipt: result.receipt,
        });
        expect(
          inspectStrictV2AtomicAcceptedReceipt(reopened, { ...terms, previewToken: 'other' }),
        ).toEqual({ status: 'conflict', admissionAllowed: false });
        expect(
          admitExperimentalStrictV2(reopened, terms, inputs, readStrictV2AdmissionBudget),
        ).toEqual({
          replayed: true,
          receipt: result.receipt,
        });
        expect(snapshot(reopened)).toEqual(committed);
      } finally {
        reopened.close();
      }
    } finally {
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rolls back reservation, attempt, journal and receipt when marker insertion fails', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-accepted-rollback-'));
    const { db, terms } = ready(join(directory, 'history.db'));
    try {
      const before = snapshot(db);
      db.exec(`CREATE TRIGGER accepted_marker_abort AFTER INSERT ON strict_v2_accepted_provenance
        BEGIN SELECT RAISE(ABORT, 'marker failure'); END`);
      expect(() =>
        admitExperimentalStrictV2(db, terms, inputs, readStrictV2AdmissionBudget),
      ).toThrow(/marker failure/);
      expect(snapshot(db)).toEqual(before);
      expect(inspectStrictV2AtomicAcceptedReceipt(db, terms)).toEqual({
        status: 'pending_or_unknown',
        admissionAllowed: false,
      });
      db.exec('DROP TRIGGER accepted_marker_abort');
      expect(
        admitExperimentalStrictV2(db, terms, inputs, readStrictV2AdmissionBudget).receipt.decision,
      ).toBe('accepted');
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not turn an unrelated late budget error into a committed refusal', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-accepted-late-error-'));
    const { db, terms } = ready(join(directory, 'history.db'));
    try {
      const before = snapshot(db);
      db.exec(`CREATE TRIGGER accepted_late_error AFTER INSERT ON strict_v2_accepted_provenance
        BEGIN SELECT RAISE(ABORT, 'Global budget exceeded'); END`);
      expect(() =>
        admitExperimentalStrictV2(db, terms, inputs, readStrictV2AdmissionBudget),
      ).toThrow(/Global budget exceeded/);
      expect(snapshot(db)).toEqual(before);
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects a tampered marker even when its protection is restored', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-accepted-tamper-'));
    const { db, terms } = ready(join(directory, 'history.db'));
    try {
      admitExperimentalStrictV2(db, terms, inputs, readStrictV2AdmissionBudget);
      const trigger = db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE name = 'strict_v2_accepted_provenance_no_update'",
        )
        .pluck()
        .get() as string;
      expect(() =>
        db
          .prepare('UPDATE strict_v2_accepted_provenance SET receipt_sha256 = ?')
          .run('0'.repeat(64)),
      ).toThrow(/append-only/);
      db.exec('DROP TRIGGER strict_v2_accepted_provenance_no_update');
      db.prepare('UPDATE strict_v2_accepted_provenance SET receipt_sha256 = ?').run('0'.repeat(64));
      db.exec(trigger);
      expect(() => inspectStrictV2AtomicAcceptedReceipt(db, terms)).toThrow(
        /invalid strict v2 accepted provenance/i,
      );
      expect(() =>
        inspectStrictV2AtomicAcceptedReceipt(db, { ...terms, previewToken: 'other' }),
      ).toThrow(/invalid strict v2 accepted provenance/i);
      expect(() =>
        admitExperimentalStrictV2(db, terms, inputs, readStrictV2AdmissionBudget),
      ).toThrow(/invalid strict v2 accepted provenance/i);
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('withholds a marked acceptance if contradictory refusal provenance exists', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-accepted-contradiction-'));
    const { db, terms } = ready(join(directory, 'history.db'));
    try {
      const accepted = admitExperimentalStrictV2(db, terms, inputs, readStrictV2AdmissionBudget);
      const before = snapshot(db);
      db.prepare(
        `INSERT INTO main.strict_v2_refusal_provenance (root_id, request_id, receipt_sha256)
         VALUES (?, ?, ?)`,
      ).run(terms.rootId, terms.requestId, '0'.repeat(64));
      for (const request of [terms, { ...terms, previewToken: 'other' }]) {
        expect(() => inspectStrictV2AtomicAcceptedReceipt(db, request)).toThrow(
          /contradictory strict v2 admission provenance/i,
        );
      }
      expect(() =>
        admitExperimentalStrictV2(db, terms, inputs, readStrictV2AdmissionBudget),
      ).toThrow(/contradictory strict v2 admission provenance/i);
      expect(snapshot(db)).toEqual(before);
      expect(accepted.receipt.decision).toBe('accepted');
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rolls back acceptance when the admission callback creates contradictory provenance', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-accepted-cross-marker-'));
    const { db, terms } = ready(join(directory, 'history.db'));
    try {
      const before = snapshot(db);
      db.exec(`CREATE TRIGGER accepted_cross_marker AFTER INSERT ON strict_v2_resume_decisions
        WHEN NEW.decision = 'accepted'
        BEGIN
          INSERT INTO strict_v2_refusal_provenance (root_id, request_id, receipt_sha256)
          VALUES (NEW.root_id, NEW.request_id, NEW.receipt_sha256);
        END`);
      expect(() =>
        admitExperimentalStrictV2(db, terms, inputs, readStrictV2AdmissionBudget),
      ).toThrow(/contradictory strict v2 admission provenance/i);
      expect(snapshot(db)).toEqual(before);
      expect(db.prepare('SELECT * FROM strict_v2_refusal_provenance').all()).toEqual([]);
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rolls back acceptance when marker insertion creates contradictory refusal provenance', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-accepted-marker-contradiction-'));
    const { db, terms } = ready(join(directory, 'history.db'));
    try {
      const before = snapshot(db);
      db.exec(`CREATE TRIGGER accepted_marker_cross_marker
        AFTER INSERT ON strict_v2_accepted_provenance
        BEGIN
          INSERT INTO strict_v2_refusal_provenance (root_id, request_id, receipt_sha256)
          VALUES (NEW.root_id, NEW.request_id, NEW.receipt_sha256);
        END`);
      expect(() =>
        admitExperimentalStrictV2(db, terms, inputs, readStrictV2AdmissionBudget),
      ).toThrow(/contradictory strict v2 admission provenance/i);
      expect(snapshot(db)).toEqual(before);
      expect(db.prepare('SELECT * FROM strict_v2_refusal_provenance').all()).toEqual([]);
      expect(inspectStrictV2AtomicAcceptedReceipt(db, terms)).toEqual({
        status: 'pending_or_unknown',
        admissionAllowed: false,
      });
      db.exec('DROP TRIGGER accepted_marker_cross_marker');
      expect(
        admitExperimentalStrictV2(db, terms, inputs, readStrictV2AdmissionBudget).receipt.decision,
      ).toBe('accepted');
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('upgrades v13 without backfill and refuses missing or corrupt migration history', () => {
    const db = strictV2Fixture();
    try {
      insertExperimentalReceipt(db, { ...receipt, generation: 1 });
      revertVersion16(db);
      db.exec(
        'DROP TABLE strict_v2_startup_intents; DROP TABLE strict_v2_accepted_provenance; DELETE FROM _migrations WHERE version IN (14, 15)',
      );
      expect(applyMigrations(db)).toMatchObject({ applied: true, version: 19 });
      expect(db.prepare('SELECT * FROM strict_v2_accepted_provenance').all()).toEqual([]);
      expect(inspectStrictV2AtomicAcceptedReceipt(db, approval)).toEqual({
        status: 'unverified',
        admissionAllowed: false,
      });
      expect(db.prepare('SELECT checksum FROM _migrations WHERE version = 14').get()).toEqual({
        checksum: createHash('sha256')
          .update(STRICT_V2_ACCEPTED_RECEIPT_SQL)
          .digest('hex')
          .slice(0, 16),
      });
      db.prepare("UPDATE _migrations SET checksum = 'bad' WHERE version = 14").run();
      expect(() => applyMigrations(db)).toThrow(/Migration 14 checksum mismatch/);
      db.exec('DELETE FROM _migrations WHERE version = 14');
      expect(() => applyMigrations(db)).toThrow(/accepted provenance marker missing/);
    } finally {
      db.close();
    }
  });
});
