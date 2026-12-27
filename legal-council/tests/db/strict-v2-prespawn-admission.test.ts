import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { admitStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-admission.js';
import { abandonStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-abandon.js';
import { bindStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-binding.js';
import { claimStrictV2Execution } from '../../src/db/strict-v2-execution-claim.js';
import { claimStrictV2StartupIntent } from '../../src/db/strict-v2-startup-intent.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { adaptVerifiedStrictV2GenerationHistory } from '../../src/services/strict-v2-experimental.js';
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
const inputs = {
  compatibility,
  validate: validateStrictV2History,
  generations: { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
  validateGenerations: validateStrictV2GenerationPolicy,
};

function fixture(path?: string) {
  const { db, input } = strictV2InitialFixture(path);
  publishAcceptedActorHistory(db, input);
  const preview = previewStrictV2(
    db,
    'root',
    compatibility,
    inputs.validate,
    readStrictV2AdmissionBudget,
    inputs.generations,
    inputs.validateGenerations,
  );
  const approval = {
    version: 2 as const,
    rootId: 'root',
    requestId: 'request',
    previewToken: preview.previewToken,
    approvedCapUsd: 2,
    confirmCost: true as const,
    acknowledgeUncertainCharges: true as const,
  };
  expect(preview.replayValid).toBe(true);
  return { db, approval };
}

function snapshot(db: Database.Database) {
  return Object.fromEntries(
    [
      'runs',
      'strict_v2_roots',
      'strict_v2_attempts',
      'strict_v2_spawn_capabilities',
      'strict_v2_spawn_capability_bindings',
      'strict_v2_journal',
      'strict_v2_operation_receipts',
      'strict_v2_resume_decisions',
      'strict_v2_accepted_provenance',
      'strict_v2_refusal_provenance',
      'strict_v2_startup_intents',
    ].map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]),
  );
}

describe('strict v2 pre-spawn admission', () => {
  it('checks read-only preconditions in the admission transaction, but not on replay', () => {
    const { db, approval } = fixture();
    try {
      const before = snapshot(db);
      expect(() =>
        admitStrictV2Prespawn(
          db,
          approval,
          {
            ...inputs,
            precondition(connection) {
              expect(connection.inTransaction).toBe(true);
              throw new Error('configuration changed');
            },
          },
          readStrictV2AdmissionBudget,
        ),
      ).toThrow('configuration changed');
      expect(snapshot(db)).toEqual(before);

      expect(() =>
        admitStrictV2Prespawn(
          db,
          approval,
          {
            ...inputs,
            precondition(connection) {
              connection
                .prepare("UPDATE runs SET heartbeat_at = 'changed' WHERE id = ?")
                .run('root');
            },
          },
          readStrictV2AdmissionBudget,
        ),
      ).toThrow('precondition changed the database');
      expect(snapshot(db)).toEqual(before);

      const admission = admitStrictV2Prespawn(db, approval, inputs, readStrictV2AdmissionBudget);
      const replay = admitStrictV2Prespawn(
        db,
        approval,
        {
          ...inputs,
          precondition() {
            throw new Error('replay must not recheck configuration');
          },
        },
        readStrictV2AdmissionBudget,
      );
      expect(replay).toEqual({ replayed: true, receipt: admission.receipt });
    } finally {
      db.close();
    }
  });

  it.each(['stale_preview', 'budget_exceeded'] as const)(
    'records and replays %s without reserving or creating a generation',
    (code) => {
      const { db, approval } = fixture();
      try {
        if (code === 'budget_exceeded') {
          setAppState(db, 'config.global_budget_usd', '1');
          approval.previewToken = previewStrictV2(
            db,
            'root',
            compatibility,
            inputs.validate,
            readStrictV2AdmissionBudget,
            inputs.generations,
            inputs.validateGenerations,
          ).previewToken;
        }
        const terms =
          code === 'stale_preview' ? { ...approval, previewToken: 'stale-token' } : approval;
        const before = snapshot(db);
        const result = admitStrictV2Prespawn(db, terms, inputs, readStrictV2AdmissionBudget);
        expect(result).toMatchObject({
          replayed: false,
          receipt: { approval: terms, decision: 'rejected', code, generation: null },
        });
        expect(result).not.toHaveProperty('capability');
        const after = snapshot(db);
        expect(after).toEqual({
          ...before,
          strict_v2_resume_decisions: expect.arrayContaining([expect.anything()]),
          strict_v2_refusal_provenance: expect.arrayContaining([expect.anything()]),
        });
        expect(after.strict_v2_resume_decisions).toHaveLength(1);
        expect(after.strict_v2_refusal_provenance).toHaveLength(1);
        expect(admitStrictV2Prespawn(db, terms, inputs, readStrictV2AdmissionBudget)).toEqual({
          replayed: true,
          receipt: result.receipt,
        });
        expect(() =>
          admitStrictV2Prespawn(
            db,
            { ...terms, approvedCapUsd: 1 },
            inputs,
            readStrictV2AdmissionBudget,
          ),
        ).toThrow(/conflict/);
        expect(snapshot(db)).toEqual(after);
      } finally {
        db.close();
      }
    },
  );

  it('rejects a pending legacy startup intent without changing it or admission state', () => {
    const { db, approval } = fixture();
    try {
      claimStrictV2StartupIntent(db, { ...approval, requestId: 'legacy-request' });
      const before = snapshot(db);
      expect(() =>
        admitStrictV2Prespawn(db, approval, inputs, readStrictV2AdmissionBudget),
      ).toThrow(/startup outcome is unresolved/);
      expect(snapshot(db)).toEqual(before);
    } finally {
      db.close();
    }
  });

  it.each([
    ['UPDATE', 'runs', "NEW.id = 'root' AND NEW.status = 'running'"],
    ['INSERT', 'strict_v2_attempts', 'NEW.generation = 2'],
    ['UPDATE', 'strict_v2_roots', 'NEW.active_generation = 2'],
    ['INSERT', 'strict_v2_spawn_capabilities', 'NEW.generation = 2'],
    ['INSERT', 'strict_v2_journal', "NEW.operation_type = 'resume_admitted'"],
    ['INSERT', 'strict_v2_operation_receipts', "NEW.kind = 'resume_admitted'"],
    ['INSERT', 'strict_v2_resume_decisions', "NEW.decision = 'accepted'"],
    ['INSERT', 'strict_v2_accepted_provenance', '1'],
  ])('rolls back admission after %s on %s', (operation, table, condition) => {
    const { db, approval } = fixture();
    try {
      const before = snapshot(db);
      db.exec(`CREATE TRIGGER prespawn_abort AFTER ${operation} ON ${table}
        WHEN ${condition} BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
      expect(() =>
        admitStrictV2Prespawn(db, approval, inputs, readStrictV2AdmissionBudget),
      ).toThrow(/injected failure/);
      expect(snapshot(db)).toEqual(before);
      db.exec('DROP TRIGGER prespawn_abort');
      expect(
        admitStrictV2Prespawn(db, approval, inputs, readStrictV2AdmissionBudget).receipt.decision,
      ).toBe('accepted');
    } finally {
      db.close();
    }
  });

  it.each(['strict_v2_resume_decisions', 'strict_v2_refusal_provenance'])(
    'rolls back a refusal when %s insertion fails',
    (table) => {
      const { db, approval } = fixture();
      try {
        const terms = { ...approval, previewToken: 'stale-token' };
        const before = snapshot(db);
        db.exec(`CREATE TRIGGER prespawn_abort AFTER INSERT ON ${table}
          BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
        expect(() => admitStrictV2Prespawn(db, terms, inputs, readStrictV2AdmissionBudget)).toThrow(
          /injected failure/,
        );
        expect(snapshot(db)).toEqual(before);
        db.exec('DROP TRIGGER prespawn_abort');
        expect(
          admitStrictV2Prespawn(db, terms, inputs, readStrictV2AdmissionBudget).receipt.code,
        ).toBe('stale_preview');
      } finally {
        db.close();
      }
    },
  );

  it.each([
    ['UPDATE', 'strict_v2_attempts', "NEW.generation = 2 AND NEW.state = 'active'"],
    ['UPDATE', 'runs', "NEW.id = 'root' AND NEW.owner_pid IS NOT NULL"],
    ['INSERT', 'strict_v2_spawn_capability_bindings', '1'],
    ['INSERT', 'strict_v2_journal', "NEW.operation_type = 'resume_bound'"],
    ['INSERT', 'strict_v2_operation_receipts', "NEW.kind = 'resume_bound'"],
  ])('rolls back binding after %s on %s', (operation, table, condition) => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-prespawn-bind-rollback-'));
    const { db, approval } = fixture(join(dir, 'test.db'));
    try {
      const admission = admitStrictV2Prespawn(db, approval, inputs, readStrictV2AdmissionBudget);
      if (admission.replayed || !admission.capability) throw new Error('Missing capability');
      const binding = {
        rootId: 'root',
        generation: 2,
        capability: admission.capability,
        processIdentity: 'child',
      };
      const claim = claimStrictV2Execution(db, 'root');
      try {
        const before = snapshot(db);
        db.exec(`CREATE TRIGGER prespawn_abort AFTER ${operation} ON ${table}
          WHEN ${condition} BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
        expect(() => bindStrictV2Prespawn(db, binding, claim)).toThrow(/injected failure/);
        expect(snapshot(db)).toEqual(before);
        db.exec('DROP TRIGGER prespawn_abort');
        expect(bindStrictV2Prespawn(db, binding, claim).handshakeNonceId).toBeTruthy();
      } finally {
        claim.release();
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['UPDATE', 'strict_v2_attempts', "NEW.generation = 2 AND NEW.state = 'abandoned'"],
    ['INSERT', 'strict_v2_journal', "NEW.operation_type = 'resume_abandoned'"],
    ['INSERT', 'strict_v2_operation_receipts', "NEW.kind = 'resume_abandoned'"],
  ])('rolls back abandonment after %s on %s', (operation, table, condition) => {
    const { db, approval } = fixture();
    try {
      admitStrictV2Prespawn(db, approval, inputs, readStrictV2AdmissionBudget);
      const before = snapshot(db);
      db.exec(`CREATE TRIGGER prespawn_abort AFTER ${operation} ON ${table}
        WHEN ${condition} BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
      expect(() => abandonStrictV2Prespawn(db, 'root', 2)).toThrow(/injected failure/);
      expect(snapshot(db)).toEqual(before);
      db.exec('DROP TRIGGER prespawn_abort');
      abandonStrictV2Prespawn(db, 'root', 2);
      expect(
        db.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
      ).toBe('abandoned');
    } finally {
      db.close();
    }
  });

  it('commits an unbound generation and full reservation before returning a one-time capability', () => {
    const { db, approval } = fixture();
    try {
      const first = admitStrictV2Prespawn(db, approval, inputs, readStrictV2AdmissionBudget);
      expect(first).toMatchObject({
        replayed: false,
        receipt: { decision: 'accepted', generation: 2 },
      });
      if (first.replayed || !first.capability) throw new Error('Missing capability');
      expect(first.capability).toMatch(/^[0-9a-f]{64}$/);
      expect(
        db.prepare('SELECT capability_sha256 FROM strict_v2_spawn_capabilities').pluck().get(),
      ).toBe(createHash('sha256').update(first.capability).digest('hex'));
      expect(
        db.prepare("SELECT status, owner_pid, cost_cap_usd FROM runs WHERE id = 'root'").get(),
      ).toEqual({
        status: 'running',
        owner_pid: null,
        cost_cap_usd: 2,
      });
      expect(
        adaptVerifiedStrictV2GenerationHistory(db, 'root', compatibility).state.attempts.at(-1),
      ).toMatchObject({ generation: 2, state: 'unbound', ownerPid: null, processIdentity: null });
      expect(admitStrictV2Prespawn(db, approval, inputs, readStrictV2AdmissionBudget)).toEqual({
        replayed: true,
        receipt: first.receipt,
      });
      expect(() =>
        admitStrictV2Prespawn(
          db,
          { ...approval, approvedCapUsd: 1 },
          inputs,
          readStrictV2AdmissionBudget,
        ),
      ).toThrow(/conflict/);
      expect(db.prepare('SELECT count(*) FROM strict_v2_spawn_capabilities').pluck().get()).toBe(1);
    } finally {
      db.close();
    }
  });

  it('rolls back every admission write on a late failure', () => {
    const { db, approval } = fixture();
    try {
      db.exec(`CREATE TRIGGER prespawn_abort AFTER INSERT ON strict_v2_accepted_provenance
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
      expect(() =>
        admitStrictV2Prespawn(db, approval, inputs, readStrictV2AdmissionBudget),
      ).toThrow(/injected failure/);
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('errored');
      for (const table of ['strict_v2_spawn_capabilities', 'strict_v2_resume_decisions']) {
        expect(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get()).toBe(0);
      }
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(1);
    } finally {
      db.close();
    }
  });

  it('binds only the correct capability while holding the execution claim', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-prespawn-'));
    const { db, approval } = fixture(join(dir, 'test.db'));
    try {
      const admission = admitStrictV2Prespawn(db, approval, inputs, readStrictV2AdmissionBudget);
      if (admission.replayed || !admission.capability) throw new Error('Missing capability');
      const claim = claimStrictV2Execution(db, 'root');
      try {
        const binding = {
          rootId: 'root',
          generation: 2,
          capability: admission.capability,
          processIdentity: 'child-identity',
        };
        expect(() =>
          bindStrictV2Prespawn(db, { ...binding, capability: '0'.repeat(64) }, claim),
        ).toThrow(/capability/);
        expect(
          db.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
        ).toBe('unbound');
        const result = bindStrictV2Prespawn(db, binding, claim);
        expect(result.handshakeNonceId).toBeTruthy();
        expect(
          db
            .prepare('SELECT worker_pid, process_identity FROM strict_v2_spawn_capability_bindings')
            .get(),
        ).toEqual({ worker_pid: process.pid, process_identity: 'child-identity' });
        expect(
          adaptVerifiedStrictV2GenerationHistory(db, 'root', compatibility).state.attempts.at(-1),
        ).toMatchObject({
          generation: 2,
          state: 'active',
          ownerPid: process.pid,
          processIdentity: 'child-identity',
        });
        expect(() => bindStrictV2Prespawn(db, binding, claim)).toThrow(/unbound/);
      } finally {
        claim.release();
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects forged, wrong-root and released claims', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-prespawn-claim-'));
    const path = join(dir, 'test.db');
    const { db, approval } = fixture(path);
    try {
      const admission = admitStrictV2Prespawn(db, approval, inputs, readStrictV2AdmissionBudget);
      if (admission.replayed || !admission.capability) throw new Error('Missing capability');
      const binding = {
        rootId: 'root',
        generation: 2,
        capability: admission.capability,
        processIdentity: 'child',
      };
      const wrongRoot = claimStrictV2Execution(db, 'other');
      try {
        expect(() => bindStrictV2Prespawn(db, binding, wrongRoot)).toThrow(/claim/);
        expect(() =>
          bindStrictV2Prespawn(db, binding, {
            databaseIdentity: path,
            assertHeld() {},
            release() {},
          }),
        ).toThrow(/claim/);
      } finally {
        wrongRoot.release();
      }
      const claim = claimStrictV2Execution(db, 'root');
      claim.release();
      expect(() => bindStrictV2Prespawn(db, binding, claim)).toThrow(/claim/);
      expect(
        db.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
      ).toBe('unbound');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fences a late bind after abandonment without releasing the reservation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-prespawn-abandon-'));
    const { db, approval } = fixture(join(dir, 'test.db'));
    try {
      const admission = admitStrictV2Prespawn(db, approval, inputs, readStrictV2AdmissionBudget);
      if (admission.replayed || !admission.capability) throw new Error('Missing capability');
      abandonStrictV2Prespawn(db, 'root', 2);
      const claim = claimStrictV2Execution(db, 'root');
      try {
        expect(() =>
          bindStrictV2Prespawn(
            db,
            {
              rootId: 'root',
              generation: 2,
              capability: admission.capability!,
              processIdentity: 'late',
            },
            claim,
          ),
        ).toThrow(/unbound/);
      } finally {
        claim.release();
      }
      expect(
        adaptVerifiedStrictV2GenerationHistory(db, 'root', compatibility).state.attempts.at(-1),
      ).toMatchObject({ generation: 2, state: 'abandoned', ownerPid: null });
      expect(db.prepare("SELECT status, cost_cap_usd FROM runs WHERE id = 'root'").get()).toEqual({
        status: 'running',
        cost_cap_usd: 2,
      });
      expect(admitStrictV2Prespawn(db, approval, inputs, readStrictV2AdmissionBudget)).toEqual({
        replayed: true,
        receipt: admission.receipt,
      });
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('readmits an abandoned generation without double-reserving or reviving its capability', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-prespawn-readmit-'));
    const { db, approval } = fixture(join(dir, 'test.db'));
    try {
      setAppState(db, 'config.global_budget_usd', '2');
      const firstPreview = previewStrictV2(
        db,
        'root',
        compatibility,
        inputs.validate,
        readStrictV2AdmissionBudget,
        inputs.generations,
        inputs.validateGenerations,
      );
      const first = admitStrictV2Prespawn(
        db,
        { ...approval, previewToken: firstPreview.previewToken },
        inputs,
        readStrictV2AdmissionBudget,
      );
      if (first.replayed || !first.capability) throw new Error('Missing capability');
      abandonStrictV2Prespawn(db, 'root', 2);
      const preview = previewStrictV2(
        db,
        'root',
        compatibility,
        inputs.validate,
        readStrictV2AdmissionBudget,
        inputs.generations,
        inputs.validateGenerations,
      );
      expect(preview.replayValid).toBe(true);
      const terms = { ...approval, requestId: 'second', previewToken: preview.previewToken };
      const second = admitStrictV2Prespawn(db, terms, inputs, readStrictV2AdmissionBudget);
      expect(second).toMatchObject({
        replayed: false,
        receipt: { decision: 'accepted', generation: 3 },
      });
      if (second.replayed || !second.capability) throw new Error('Missing capability');
      expect(second.capability).not.toBe(first.capability);
      expect(admitStrictV2Prespawn(db, terms, inputs, readStrictV2AdmissionBudget)).toEqual({
        replayed: true,
        receipt: second.receipt,
      });
      const claim = claimStrictV2Execution(db, 'root');
      try {
        expect(() =>
          bindStrictV2Prespawn(
            db,
            {
              rootId: 'root',
              generation: 2,
              capability: first.capability!,
              processIdentity: 'late',
            },
            claim,
          ),
        ).toThrow(/unbound/);
        bindStrictV2Prespawn(
          db,
          { rootId: 'root', generation: 3, capability: second.capability, processIdentity: 'new' },
          claim,
        );
      } finally {
        claim.release();
      }
      expect(
        db
          .prepare(
            "SELECT sum(cost_cap_usd) FROM runs WHERE parent_run_id IS NULL AND status = 'running'",
          )
          .pluck()
          .get(),
      ).toBe(2);
      expect(
        adaptVerifiedStrictV2GenerationHistory(db, 'root', compatibility).state.attempts.map(
          (attempt) => attempt.state,
        ),
      ).toEqual(['drained', 'abandoned', 'active']);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rolls back a failed readmission and refuses an over-budget retained reservation', () => {
    const { db, approval } = fixture();
    try {
      const first = admitStrictV2Prespawn(db, approval, inputs, readStrictV2AdmissionBudget);
      if (first.replayed || !first.capability) throw new Error('Missing capability');
      abandonStrictV2Prespawn(db, 'root', 2);
      const preview = previewStrictV2(
        db,
        'root',
        compatibility,
        inputs.validate,
        readStrictV2AdmissionBudget,
        inputs.generations,
        inputs.validateGenerations,
      );
      const terms = { ...approval, requestId: 'second', previewToken: preview.previewToken };
      const before = snapshot(db);
      db.exec(`CREATE TRIGGER prespawn_readmit_abort AFTER INSERT ON strict_v2_accepted_provenance
        BEGIN SELECT RAISE(ABORT, 'injected readmission failure'); END`);
      expect(() => admitStrictV2Prespawn(db, terms, inputs, readStrictV2AdmissionBudget)).toThrow(
        /injected readmission failure/,
      );
      expect(snapshot(db)).toEqual(before);
      db.exec('DROP TRIGGER prespawn_readmit_abort');
      setAppState(db, 'config.global_budget_usd', '1');
      const reducedPreview = previewStrictV2(
        db,
        'root',
        compatibility,
        inputs.validate,
        readStrictV2AdmissionBudget,
        inputs.generations,
        inputs.validateGenerations,
      );
      const result = admitStrictV2Prespawn(
        db,
        { ...terms, previewToken: reducedPreview.previewToken },
        inputs,
        readStrictV2AdmissionBudget,
      );
      expect(result).toMatchObject({ receipt: { decision: 'rejected', code: 'budget_exceeded' } });
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(2);
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('running');
    } finally {
      db.close();
    }
  });

  it('cannot abandon an already-bound generation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-prespawn-bound-'));
    const { db, approval } = fixture(join(dir, 'test.db'));
    try {
      const admission = admitStrictV2Prespawn(db, approval, inputs, readStrictV2AdmissionBudget);
      if (admission.replayed || !admission.capability) throw new Error('Missing capability');
      const claim = claimStrictV2Execution(db, 'root');
      try {
        bindStrictV2Prespawn(
          db,
          {
            rootId: 'root',
            generation: 2,
            capability: admission.capability,
            processIdentity: 'child',
          },
          claim,
        );
        expect(() => abandonStrictV2Prespawn(db, 'root', 2)).toThrow(/unbound/);
      } finally {
        claim.release();
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
