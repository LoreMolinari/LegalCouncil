import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import {
  admitExperimentalStrictV2,
  decideStrictV2DiagnosticAdmission,
  lookupStrictV2Admission,
} from '../../src/db/strict-v2-admission.js';
import { canonicalJson, canonicalJsonSha256 } from '../../src/db/strict-v2-canonical.js';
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

const compatibility = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};

function approval(db: Database.Database) {
  return {
    version: 2 as const,
    rootId: 'root',
    requestId: 'request',
    previewToken: previewStrictV2(
      db,
      'root',
      compatibility,
      validateStrictV2History,
      readStrictV2AdmissionBudget,
    ).previewToken,
    approvedCapUsd: 2,
    confirmCost: true as const,
    acknowledgeUncertainCharges: true as const,
  };
}

function decide(db: Database.Database, terms: ReturnType<typeof approval>) {
  return decideStrictV2DiagnosticAdmission(
    db,
    terms,
    compatibility,
    validateStrictV2History,
    readStrictV2AdmissionBudget,
  );
}

describe('experimental transactional diagnostic admission', () => {
  it('binds the original approval even if the validator mutates the caller input', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const terms = approval(db);
      const original = { ...terms };
      let validations = 0;
      const first = decideStrictV2DiagnosticAdmission(
        db,
        terms,
        compatibility,
        (history, binding) => {
          validations += 1;
          terms.requestId = 'mutated';
          terms.previewToken = 'mutated';
          terms.approvedCapUsd = 1;
          return validateStrictV2History(history, binding);
        },
        readStrictV2AdmissionBudget,
      );
      expect(validations).toBeGreaterThan(0);
      expect(first).toMatchObject({
        replayed: false,
        receipt: { approval: original, decision: 'rejected', code: 'admission_unavailable' },
      });
      expect(lookupStrictV2Admission(db, 'root', 'mutated')).toEqual({
        status: 'pending_or_unknown',
      });
      expect(decide(db, original)).toEqual({ replayed: true, receipt: first.receipt });
      expect(lookupStrictV2Admission(db, 'root', 'request')).toEqual({
        status: 'recorded',
        receipt: first.receipt,
      });
      expect(db.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get()).toBe(1);
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(1);
    } finally {
      db.close();
    }
  });

  it('persists a refusal for a fresh valid preview and replays it before revalidation', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const terms = approval(db);
      const first = decide(db, terms);
      expect(first).toMatchObject({
        replayed: false,
        receipt: { approval: terms, decision: 'rejected', code: 'admission_unavailable' },
      });
      setAppState(db, 'config.global_budget_usd', '40');
      expect(decide(db, terms)).toEqual({ replayed: true, receipt: first.receipt });
      expect(() => decide(db, { ...terms, approvedCapUsd: 1 })).toThrow(/approval conflict/);
      expect(lookupStrictV2Admission(db, 'root', 'request')).toEqual({
        status: 'recorded',
        receipt: first.receipt,
      });
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(1);
      expect(db.prepare('SELECT active_generation FROM strict_v2_roots').pluck().get()).toBe(1);
    } finally {
      db.close();
    }
  });

  it('detects a stale preview after another connection commits a settings change', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-diagnostic-admission-'));
    const path = join(directory, 'history.db');
    const { db, input } = strictV2InitialFixture(path);
    try {
      publishAcceptedActorHistory(db, input);
      const terms = approval(db);
      const other = new Database(path);
      try {
        setAppState(other, 'config.global_budget_usd', '40');
      } finally {
        other.close();
      }
      expect(decide(db, terms).receipt.code).toBe('stale_preview');
      db.close();
      const reopened = new Database(path);
      try {
        prepareStrictV2Writer(reopened);
        expect(decide(reopened, terms)).toMatchObject({
          replayed: true,
          receipt: { code: 'stale_preview' },
        });
      } finally {
        reopened.close();
      }
    } finally {
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('preserves a clean boundary after a refusal and permits a fresh experimental request', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const original = approval(db);
      expect(decide(db, original).receipt.code).toBe('admission_unavailable');
      const next = approval(db);
      expect(next.previewToken).not.toBe(original.previewToken);
      expect(
        previewStrictV2(
          db,
          'root',
          compatibility,
          validateStrictV2History,
          readStrictV2AdmissionBudget,
        ),
      ).toMatchObject({
        replayValid: true,
        eligible: false,
        admissionAllowed: false,
      });
      const result = admitExperimentalStrictV2(
        db,
        { ...next, requestId: 'new-request' },
        {
          compatibility,
          validate: validateStrictV2History,
          generations: {
            replay: replayStrictV2Generations,
            verify: verifyStrictV2GenerationHistory,
          },
          owner: { processIdentity: 'owner', handshakeNonceId: 'nonce-2' },
          operationId: 'resume-2',
        },
        readStrictV2AdmissionBudget,
      );
      expect(result.receipt).toMatchObject({ decision: 'accepted', generation: 2 });
      expect(() => lookupStrictV2Admission(db, 'root', 'new-request')).toThrow(/provenance/);
    } finally {
      db.close();
    }
  });

  it('rejects corrupted or forged single-generation decisions even after protections are restored', () => {
    for (const alteration of ['bad-hash', 'accepted'] as const) {
      const { db, input } = strictV2InitialFixture();
      try {
        publishAcceptedActorHistory(db, input);
        const terms = approval(db);
        const first = decide(db, terms);
        const trigger = db
          .prepare(
            "SELECT sql FROM sqlite_master WHERE name = 'strict_v2_resume_decisions_no_update'",
          )
          .pluck()
          .get() as string;
        db.exec('DROP TRIGGER strict_v2_resume_decisions_no_update');
        if (alteration === 'bad-hash') {
          db.prepare('UPDATE strict_v2_resume_decisions SET receipt_sha256 = ?').run(
            '0'.repeat(64),
          );
        } else {
          db.pragma('foreign_keys = OFF');
          const forged = {
            ...first.receipt,
            decision: 'accepted',
            code: 'accepted',
            generation: 2,
          };
          db.prepare(
            `UPDATE strict_v2_resume_decisions SET decision = 'accepted', code = 'accepted',
             generation = 2, receipt_bytes = ?, receipt_sha256 = ?`,
          ).run(Buffer.from(canonicalJson(forged)), canonicalJsonSha256(forged));
          db.pragma('foreign_keys = ON');
        }
        db.exec(trigger);
        expect(
          previewStrictV2(
            db,
            'root',
            compatibility,
            validateStrictV2History,
            readStrictV2AdmissionBudget,
          ),
        ).toMatchObject({
          replayValid: false,
          admissionAllowed: false,
          recordedSpendUsd: null,
        });
      } finally {
        db.close();
      }
    }
  });

  it('refuses a mismatched cap and a fresh preview of invalid history', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      expect(decide(db, { ...approval(db), approvedCapUsd: 3 }).receipt.code).toBe(
        'approval_cap_mismatch',
      );
      db.prepare("UPDATE transcripts SET content = 'tampered' WHERE id = 'strict:call'").run();
      expect(decide(db, { ...approval(db), requestId: 'invalid' }).receipt.code).toBe(
        'invalid_history',
      );
    } finally {
      db.close();
    }
  });

  it('rolls back a receipt if insertion fails', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const terms = approval(db);
      db.exec(`CREATE TRIGGER admission_diagnostic_abort AFTER INSERT ON strict_v2_resume_decisions
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END;`);
      expect(() => decide(db, terms)).toThrow(/injected failure/);
      expect(lookupStrictV2Admission(db, 'root', 'request')).toEqual({
        status: 'pending_or_unknown',
      });
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(1);
    } finally {
      db.close();
    }
  });
});
