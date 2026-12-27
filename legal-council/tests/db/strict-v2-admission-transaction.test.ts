import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { canonicalJson, canonicalJsonSha256 } from '../../src/db/strict-v2-canonical.js';
import {
  admitExperimentalStrictV2,
  lookupStrictV2Admission,
} from '../../src/db/strict-v2-admission.js';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { publishStrictV2Drain } from '../../src/db/strict-v2-drain.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { reconcileStrictV2AtomicDecision } from '../../src/db/strict-v2-accepted-receipt.js';
import { reserveStrictV2ResumeCap } from '../../src/db/strict-v2-reservation.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { advanceTurn } from '../../src/engine/state-machine.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { save } from '../../src/engine/strict-worker-state.js';
import {
  adaptVerifiedStrictV2GenerationHistory,
  createStrictV2WorkerStore,
  replayExperimentalPersistedStrictV2Generations,
} from '../../src/services/strict-v2-experimental.js';
import { runStrictV2WithLifecycleDrain } from '../../src/services/strict-v2-lifecycle-drain.js';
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

function terms(db: Database.Database) {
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

function inputs() {
  return {
    compatibility,
    validate: validateStrictV2History,
    generations: {
      replay: replayStrictV2Generations,
      verify: verifyStrictV2GenerationHistory,
    },
    owner: { processIdentity: 'experimental-owner', handshakeNonceId: 'experimental-nonce' },
    operationId: 'experimental-resume',
  };
}

function snapshot(db: Database.Database) {
  return {
    run: db.prepare("SELECT status, owner_pid, heartbeat_at FROM runs WHERE id = 'root'").get(),
    root: db.prepare('SELECT active_generation, root_revision FROM strict_v2_roots').get(),
    attempts: db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get(),
    journal: db.prepare('SELECT count(*) FROM strict_v2_journal').pluck().get(),
    operations: db.prepare('SELECT count(*) FROM strict_v2_operation_receipts').pluck().get(),
    decisions: db.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get(),
  };
}

async function cleanBoundary(
  db: Database.Database,
  input: ReturnType<typeof strictV2InitialFixture>['input'],
) {
  Object.assign(input.snapshot.run.provider, {
    provider: 'mock',
    baseUrl: '',
    model: 'mock',
    credentialScope: '',
  });
  input.snapshot.pricing.inputUsdPerMillion = 0;
  input.snapshot.pricing.outputUsdPerMillion = 0;
  input.snapshot.run.pricing = { ...input.snapshot.pricing };
  input.snapshot.run.procedure.phases[0].turns.push({ actor: 'a', act: 'reply', when: 'true' });
  const machine = createMachineState(
    input.snapshot.run.procedure,
    input.snapshot.run.root.profile,
    [],
  );
  machine.status = 'running';
  input.checkpoints[0].machine = save(machine, 0);
  strictV2Write(db, () => createStrictV2InitialHistory(db, input));
  const binding = { ...compatibility, credentialScope: '' };
  const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
  const store = createStrictV2WorkerStore(
    {
      db,
      generation: 1,
      processIdentity: owner.processIdentity,
      handshakeNonceId: owner.handshakeId,
    },
    binding,
    owner,
  );
  const result = await runStrictV2WithLifecycleDrain(db, {
    ...store,
    owner,
    lease: { rootId: 'root', epoch: 1 },
    trusted: {
      validate: () => {
        adaptVerifiedStrictV2GenerationHistory(db, 'root', binding);
        return true;
      },
    },
    interruptAfterCheckpoint: (checkpoint) => checkpoint.machine.turnsTaken === 1,
  });
  expect(result).toEqual({
    status: 'interrupted',
    reason: 'Interrupted at clean boundary',
  });
  return { binding, owner, store };
}

describe('experimental connected admission transaction', () => {
  it('rolls back a mutating admission precondition', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const before = snapshot(db);
      expect(() =>
        admitExperimentalStrictV2(
          db,
          terms(db),
          {
            ...inputs(),
            precondition: (connection) => {
              connection.prepare("UPDATE runs SET status = 'errored' WHERE id = 'root'").run();
            },
          },
          readStrictV2AdmissionBudget,
        ),
      ).toThrow(/precondition changed the database/);
      expect(snapshot(db)).toEqual(before);
    } finally {
      db.close();
    }
  });

  it('admits a real drained running root without double reservation and replays after reopening', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-clean-admission-'));
    const path = join(directory, 'history.db');
    const { db, input } = strictV2InitialFixture(path);
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network forbidden'));
    try {
      const { binding, owner, store } = await cleanBoundary(db, input);
      const approval = {
        ...terms(db),
        previewToken: previewStrictV2(
          db,
          'root',
          binding,
          validateStrictV2History,
          readStrictV2AdmissionBudget,
        ).previewToken,
      };
      expect(
        previewStrictV2(db, 'root', binding, validateStrictV2History, readStrictV2AdmissionBudget),
      ).toMatchObject({
        admissionAllowed: false,
      });
      const options = { ...inputs(), compatibility: binding };
      const before = snapshot(db);
      const stale = admitExperimentalStrictV2(
        db,
        { ...approval, requestId: 'stale', previewToken: 'stale' },
        options,
        readStrictV2AdmissionBudget,
      );
      expect(stale.receipt.code).toBe('stale_preview');
      const invalid = admitExperimentalStrictV2(
        db,
        {
          ...approval,
          requestId: 'invalid',
          approvedCapUsd: 1,
          previewToken: previewStrictV2(
            db,
            'root',
            binding,
            validateStrictV2History,
            readStrictV2AdmissionBudget,
          ).previewToken,
        },
        options,
        readStrictV2AdmissionBudget,
      );
      expect(invalid.receipt.code).toBe('invalid_eligibility');
      vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', '1.99');
      const loweredApproval = {
        ...approval,
        requestId: 'budget',
        previewToken: previewStrictV2(
          db,
          'root',
          binding,
          validateStrictV2History,
          readStrictV2AdmissionBudget,
        ).previewToken,
      };
      expect(
        admitExperimentalStrictV2(db, loweredApproval, options, readStrictV2AdmissionBudget).receipt
          .code,
      ).toBe('budget_exceeded');
      vi.unstubAllEnvs();
      expect(snapshot(db)).toEqual({ ...before, decisions: 3 });
      const freshApproval = {
        ...approval,
        previewToken: previewStrictV2(
          db,
          'root',
          binding,
          validateStrictV2History,
          readStrictV2AdmissionBudget,
        ).previewToken,
      };
      db.exec(`CREATE TRIGGER admission_abort AFTER INSERT ON strict_v2_resume_decisions
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
      expect(() =>
        admitExperimentalStrictV2(db, freshApproval, options, readStrictV2AdmissionBudget),
      ).toThrow(/injected failure/);
      expect(snapshot(db)).toEqual({ ...before, decisions: 3 });
      expect(sumRunningCaps(db)).toBe(2);
      db.exec('DROP TRIGGER admission_abort');
      const first = admitExperimentalStrictV2(
        db,
        freshApproval,
        options,
        readStrictV2AdmissionBudget,
      );
      expect(first).toMatchObject({
        replayed: false,
        receipt: { decision: 'accepted', generation: 2 },
      });
      expect(sumRunningCaps(db)).toBe(2);
      expect(() => store.writes.verifyLease(owner, { rootId: 'root', epoch: 1 })).toThrow();
      expect(adaptVerifiedStrictV2GenerationHistory(db, 'root', binding).state.status).toBe(
        'running',
      );
      expect(
        db
          .prepare('SELECT operation_type FROM strict_v2_journal ORDER BY root_revision')
          .pluck()
          .all()
          .slice(-3),
      ).toEqual(['drain', 'error', 'resume']);
      expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(1);
      expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(1);
      const committed = snapshot(db);
      db.close();
      const reopened = new Database(path);
      try {
        prepareStrictV2Writer(reopened);
        expect(
          admitExperimentalStrictV2(reopened, freshApproval, options, readStrictV2AdmissionBudget),
        ).toEqual({
          replayed: true,
          receipt: first.receipt,
        });
        expect(snapshot(reopened)).toEqual(committed);
        expect(sumRunningCaps(reopened)).toBe(2);
      } finally {
        reopened.close();
      }
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('counts a retained reservation once and rejects invalid competing caps', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const reserve = (budget: number) =>
        strictV2Write(db, () => reserveStrictV2ResumeCap(db, 'root', 2, budget, true));
      expect(reserve(2)).toEqual({ budgetUsd: 2, reservedUsd: 2, addedUsd: 0 });
      expect(() => reserve(1.99)).toThrow(/budget exceeded/);
      db.exec(
        "INSERT INTO runs (id, case_id, status, cost_cap_usd) VALUES ('other', 'case', 'running', -1)",
      );
      expect(() => reserve(10)).toThrow(/Invalid running root reservation/);
      expect(() => sumRunningCaps(db)).toThrow(/Invalid running root reservation/);
    } finally {
      db.close();
    }
  });

  it('refuses an active owner, an open turn, and an orphaned running root', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const before = snapshot(db);
      expect(
        admitExperimentalStrictV2(db, terms(db), inputs(), readStrictV2AdmissionBudget).receipt
          .code,
      ).toBe('invalid_eligibility');
      expect(snapshot(db)).toEqual({ ...before, decisions: 1 });
      const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
      const writes = strictV2WorkerWrites({
        db,
        generation: 1,
        processIdentity: owner.processIdentity,
        handshakeNonceId: owner.handshakeId,
      });
      const machine = createMachineState(
        input.snapshot.run.procedure,
        input.snapshot.run.root.profile,
        [],
      );
      machine.status = 'running';
      const turn = advanceTurn(machine);
      if (!turn) throw new Error('Missing turn');
      writes.openTurn(
        owner,
        { lease: { rootId: 'root', epoch: 1 }, childId: 'child', expectedRevision: 1 },
        save(machine, 1),
        openStrictTurn(turn, () => 1),
      );
      publishStrictV2Drain(db, {
        rootId: 'root',
        generation: 1,
        workerPid: process.pid,
        processIdentity: owner.processIdentity,
        handshakeNonceId: owner.handshakeId,
        transportDrained: true,
      });
      const open = snapshot(db);
      expect(
        admitExperimentalStrictV2(
          db,
          { ...terms(db), requestId: 'open' },
          inputs(),
          readStrictV2AdmissionBudget,
        ).receipt.code,
      ).toBe('invalid_eligibility');
      expect(snapshot(db)).toEqual({ ...open, decisions: 2 });
      expect(sumRunningCaps(db)).toBe(2);
    } finally {
      db.close();
    }

    const orphan = strictV2InitialFixture();
    try {
      strictV2Write(orphan.db, () => createStrictV2InitialHistory(orphan.db, orphan.input));
      orphan.db.prepare("UPDATE strict_v2_attempts SET state = 'orphaned', ended_at = 'now'").run();
      const before = snapshot(orphan.db);
      expect(
        admitExperimentalStrictV2(
          orphan.db,
          terms(orphan.db),
          inputs(),
          readStrictV2AdmissionBudget,
        ).receipt.code,
      ).toBe('invalid_eligibility');
      expect(snapshot(orphan.db)).toEqual({ ...before, decisions: 1 });
      expect(sumRunningCaps(orphan.db)).toBe(2);
    } finally {
      orphan.db.close();
    }
  });
  it('commits matching reservation, generation, journal and receipt and exactly replays after reopen', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-admission-transaction-'));
    const path = join(directory, 'history.db');
    const { db, input } = strictV2InitialFixture(path);
    try {
      publishAcceptedActorHistory(db, input);
      const approval = terms(db);
      const first = admitExperimentalStrictV2(db, approval, inputs(), readStrictV2AdmissionBudget);
      expect(first).toMatchObject({
        replayed: false,
        receipt: { approval, decision: 'accepted', code: 'accepted', generation: 2 },
      });
      expect(snapshot(db)).toMatchObject({
        run: {
          status: 'running',
          owner_pid: process.pid,
          heartbeat_at: first.receipt.decidedAt,
        },
        root: { active_generation: 2 },
        attempts: 2,
        decisions: 1,
      });
      expect(adaptVerifiedStrictV2GenerationHistory(db, 'root', compatibility)).toMatchObject({
        admissionAllowed: false,
        state: { status: 'running' },
      });
      expect(() => lookupStrictV2Admission(db, 'root', approval.requestId)).toThrow(/provenance/);
      const committed = snapshot(db);
      db.close();
      const reopened = new Database(path);
      try {
        prepareStrictV2Writer(reopened);
        expect(
          admitExperimentalStrictV2(reopened, approval, inputs(), readStrictV2AdmissionBudget),
        ).toEqual({
          replayed: true,
          receipt: first.receipt,
        });
        expect(snapshot(reopened)).toEqual(committed);
        expect(() =>
          admitExperimentalStrictV2(
            reopened,
            { ...approval, approvedCapUsd: 1 },
            inputs(),
            readStrictV2AdmissionBudget,
          ),
        ).toThrow(/approval conflict/);
      } finally {
        reopened.close();
      }
    } finally {
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ['attempt', 'strict_v2_attempts', 'NEW.generation = 2'],
    ['journal', 'strict_v2_journal', "NEW.operation_type = 'resume'"],
    ['operation', 'strict_v2_operation_receipts', "NEW.kind = 'resume'"],
    ['decision', 'strict_v2_resume_decisions', "NEW.decision = 'accepted'"],
  ])('rolls back every write after an injected %s failure', (_name, table, condition) => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const approval = terms(db);
      const before = snapshot(db);
      db.exec(`CREATE TRIGGER admission_abort AFTER INSERT ON ${table}
        WHEN ${condition} BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
      expect(() =>
        admitExperimentalStrictV2(db, approval, inputs(), readStrictV2AdmissionBudget),
      ).toThrow(/injected failure/);
      expect(snapshot(db)).toEqual(before);
      db.exec('DROP TRIGGER admission_abort');
      expect(
        admitExperimentalStrictV2(db, approval, inputs(), readStrictV2AdmissionBudget).receipt
          .decision,
      ).toBe('accepted');
    } finally {
      db.close();
    }
  });

  it.each(['stale_preview', 'invalid_eligibility', 'budget_exceeded'] as const)(
    'rolls back a failed %s receipt insertion',
    (code) => {
      const { db, input } = strictV2InitialFixture();
      try {
        publishAcceptedActorHistory(db, input);
        if (code === 'budget_exceeded') setAppState(db, 'config.global_budget_usd', '1');
        const approval = terms(db);
        const request =
          code === 'stale_preview' ? { ...approval, previewToken: 'stale' } : approval;
        const options =
          code === 'invalid_eligibility'
            ? { ...inputs(), validate: () => ({ ok: false as const, reason: 'invalid' }) }
            : inputs();
        if (code === 'invalid_eligibility')
          request.previewToken = previewStrictV2(
            db,
            'root',
            compatibility,
            options.validate,
            readStrictV2AdmissionBudget,
          ).previewToken;
        const before = snapshot(db);
        db.exec(`CREATE TRIGGER admission_abort AFTER INSERT ON strict_v2_resume_decisions
          BEGIN SELECT RAISE(ABORT, 'injected refusal failure'); END`);
        expect(() =>
          admitExperimentalStrictV2(db, request, options, readStrictV2AdmissionBudget),
        ).toThrow(/injected refusal failure/);
        expect(snapshot(db)).toEqual(before);
        expect(lookupStrictV2Admission(db, 'root', request.requestId)).toEqual({
          status: 'pending_or_unknown',
        });
        db.exec('DROP TRIGGER admission_abort');
        const refusal = admitExperimentalStrictV2(
          db,
          request,
          options,
          readStrictV2AdmissionBudget,
        );
        expect(refusal.receipt.code).toBe(code);
        expect(reconcileStrictV2AtomicDecision(db, request)).toEqual({
          status: 'recorded',
          admissionAllowed: false,
          receipt: refusal.receipt,
        });
        expect(reconcileStrictV2AtomicDecision(db, { ...request, approvedCapUsd: 3 })).toEqual({
          status: 'conflict',
          admissionAllowed: false,
        });
        expect(
          admitExperimentalStrictV2(db, request, options, readStrictV2AdmissionBudget),
        ).toEqual({
          replayed: true,
          receipt: refusal.receipt,
        });
        expect(snapshot(db)).toEqual({ ...before, decisions: 1 });
      } finally {
        db.close();
      }
    },
  );

  it('rolls back a refusal if its provenance cannot be committed', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const approval = { ...terms(db), previewToken: 'stale' };
      const before = snapshot(db);
      db.exec(`CREATE TEMP TRIGGER refusal_marker_abort AFTER INSERT ON main.strict_v2_refusal_provenance
        BEGIN SELECT RAISE(ABORT, 'injected provenance failure'); END`);
      expect(() =>
        admitExperimentalStrictV2(db, approval, inputs(), readStrictV2AdmissionBudget),
      ).toThrow(/injected provenance failure/);
      expect(snapshot(db)).toEqual(before);
      expect(reconcileStrictV2AtomicDecision(db, approval)).toEqual({
        status: 'pending_or_unknown',
        admissionAllowed: false,
      });
      db.exec('DROP TRIGGER refusal_marker_abort');
      const refusal = admitExperimentalStrictV2(
        db,
        approval,
        inputs(),
        readStrictV2AdmissionBudget,
      );
      expect(refusal.receipt.code).toBe('stale_preview');
      expect(reconcileStrictV2AtomicDecision(db, approval)).toMatchObject({
        status: 'recorded',
        receipt: refusal.receipt,
      });
    } finally {
      db.close();
    }
  });

  it('replays budget and stale refusals without reserving or adding execution evidence', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      setAppState(db, 'config.global_budget_usd', '1');
      const approval = terms(db);
      const before = snapshot(db);
      const refusal = admitExperimentalStrictV2(
        db,
        approval,
        inputs(),
        readStrictV2AdmissionBudget,
      );
      expect(refusal.receipt).toMatchObject({
        decision: 'rejected',
        code: 'budget_exceeded',
        generation: null,
      });
      expect(snapshot(db)).toEqual({ ...before, decisions: 1 });
      setAppState(db, 'config.global_budget_usd', '40');
      expect(
        admitExperimentalStrictV2(db, approval, inputs(), readStrictV2AdmissionBudget),
      ).toEqual({
        replayed: true,
        receipt: refusal.receipt,
      });
      expect(lookupStrictV2Admission(db, 'root', approval.requestId)).toEqual({
        status: 'recorded',
        receipt: refusal.receipt,
      });
      expect(() =>
        admitExperimentalStrictV2(
          db,
          { ...approval, approvedCapUsd: 1 },
          inputs(),
          readStrictV2AdmissionBudget,
        ),
      ).toThrow(/approval conflict/);
      const stale = admitExperimentalStrictV2(
        db,
        { ...approval, requestId: 'stale' },
        inputs(),
        readStrictV2AdmissionBudget,
      );
      expect(stale.receipt.code).toBe('stale_preview');
      expect(snapshot(db)).toEqual({ ...before, decisions: 2 });
    } finally {
      db.close();
    }
  });

  it('enforces the supplied budget reader under the admission lock', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const approval = terms(db);
      const before = snapshot(db);
      const readBudget = vi.fn((connection: Database.Database) => {
        expect(connection).toBe(db);
        expect(connection.inTransaction).toBe(true);
        return 1;
      });
      expect(
        admitExperimentalStrictV2(
          db,
          {
            ...approval,
            previewToken: previewStrictV2(
              db,
              'root',
              compatibility,
              validateStrictV2History,
              readBudget,
            ).previewToken,
          },
          inputs(),
          readBudget,
        ).receipt.code,
      ).toBe('budget_exceeded');
      expect(readBudget).toHaveBeenCalled();
      expect(snapshot(db)).toEqual({ ...before, decisions: 1 });
    } finally {
      db.close();
    }
  });

  it('refuses a budget reader that writes and rolls the write back', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      setAppState(db, 'config.global_budget_usd', '1');
      const approval = terms(db);
      const before = snapshot(db);
      const readBudget = vi.fn(() => {
        setAppState(db, 'config.global_budget_usd', '10000');
        return 10000;
      });
      expect(() => admitExperimentalStrictV2(db, approval, inputs(), readBudget)).toThrow(
        /budget reader changed the database/,
      );
      expect(readBudget).toHaveBeenCalled();
      expect(snapshot(db)).toEqual(before);
      expect(
        db
          .prepare("SELECT value FROM app_state WHERE key = 'config.global_budget_usd'")
          .pluck()
          .get(),
      ).toBe('"1"');
    } finally {
      db.close();
    }
  });

  it.each(['', '0', 'NaN', '10001', 'Infinity', '0x10', '0b10', '0o10', '1garbage'])(
    'rejects invalid stored budget %s without writing',
    (budget) => {
      const { db, input } = strictV2InitialFixture();
      try {
        publishAcceptedActorHistory(db, input);
        setAppState(db, 'config.global_budget_usd', budget);
        const approval = terms(db);
        const before = snapshot(db);
        expect(() =>
          admitExperimentalStrictV2(db, approval, inputs(), readStrictV2AdmissionBudget),
        ).toThrow(/global budget/);
        expect(snapshot(db)).toEqual(before);
      } finally {
        db.close();
      }
    },
  );

  it('only permits the environment budget to lower the stored budget', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      setAppState(db, 'config.global_budget_usd', '1');
      const approval = terms(db);
      const before = snapshot(db);
      vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', '10000');
      expect(
        admitExperimentalStrictV2(db, approval, inputs(), readStrictV2AdmissionBudget).receipt.code,
      ).toBe('budget_exceeded');
      expect(snapshot(db)).toEqual({ ...before, decisions: 1 });
      vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', 'not-a-budget');
      expect(
        admitExperimentalStrictV2(
          db,
          { ...approval, requestId: 'stale' },
          inputs(),
          readStrictV2AdmissionBudget,
        ).receipt.code,
      ).toBe('stale_preview');
      expect(snapshot(db)).toEqual({ ...before, decisions: 2 });
    } finally {
      vi.unstubAllEnvs();
      db.close();
    }
  });

  it('rejects invalid terms and unverified history without reserving', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const approval = terms(db);
      const before = snapshot(db);
      expect(() =>
        admitExperimentalStrictV2(
          db,
          { ...approval, confirmCost: false } as unknown as typeof approval,
          inputs(),
          readStrictV2AdmissionBudget,
        ),
      ).toThrow(/Invalid strict v2 approval/);
      db.prepare("UPDATE transcripts SET content = 'tampered' WHERE id = 'strict:call'").run();
      expect(
        admitExperimentalStrictV2(db, terms(db), inputs(), readStrictV2AdmissionBudget).receipt
          .code,
      ).toBe('invalid_eligibility');
      expect(snapshot(db)).toEqual({ ...before, decisions: 1 });
    } finally {
      db.close();
    }
  });

  it('does not admit a running root when its validator rejects the preview', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const reject = () => ({ ok: false as const, reason: 'invalid' });
      const approval = {
        ...terms(db),
        previewToken: previewStrictV2(
          db,
          'root',
          compatibility,
          reject,
          readStrictV2AdmissionBudget,
        ).previewToken,
      };
      const before = snapshot(db);
      const refusal = admitExperimentalStrictV2(
        db,
        approval,
        { ...inputs(), validate: reject },
        readStrictV2AdmissionBudget,
      );
      expect(refusal.receipt.code).toBe('invalid_eligibility');
      expect(
        admitExperimentalStrictV2(db, approval, inputs(), readStrictV2AdmissionBudget),
      ).toEqual({
        replayed: true,
        receipt: refusal.receipt,
      });
      expect(snapshot(db)).toEqual({ ...before, decisions: 1 });
    } finally {
      db.close();
    }
  });

  it('does not replay an acceptance if its connected persisted history is corrupted', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const approval = terms(db);
      admitExperimentalStrictV2(db, approval, inputs(), readStrictV2AdmissionBudget);
      db.prepare("UPDATE transcripts SET content = 'tampered' WHERE id = 'strict:call'").run();
      expect(() =>
        admitExperimentalStrictV2(db, approval, inputs(), readStrictV2AdmissionBudget),
      ).toThrow();
    } finally {
      db.close();
    }
  });

  it('refuses a preview if strict schema protections change before admission', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const approval = terms(db);
      const before = snapshot(db);
      const reserved = sumRunningCaps(db);
      db.exec('DROP TRIGGER strict_v2_resume_decisions_no_update');
      expect(() =>
        admitExperimentalStrictV2(db, approval, inputs(), readStrictV2AdmissionBudget),
      ).toThrow(/schema unavailable or invalid/);
      expect(snapshot(db)).toEqual(before);
      expect(sumRunningCaps(db)).toBe(reserved);
    } finally {
      db.close();
    }
  });

  it.each(['code', 'decidedAt'] as const)(
    'rejects a self-consistent accepted receipt with a mismatched %s after reopening',
    (field) => {
      const directory = mkdtempSync(join(tmpdir(), 'strict-admission-receipt-'));
      const path = join(directory, 'history.db');
      const { db, input } = strictV2InitialFixture(path);
      let reopened: Database.Database | undefined;
      try {
        publishAcceptedActorHistory(db, input);
        const approval = terms(db);
        const first = admitExperimentalStrictV2(
          db,
          approval,
          inputs(),
          readStrictV2AdmissionBudget,
        );
        const before = snapshot(db);
        const changed = {
          ...first.receipt,
          ...(field === 'code' ? { code: 'other' } : { decidedAt: 'different-time' }),
        };
        const trigger = db
          .prepare(
            "SELECT sql FROM sqlite_master WHERE name = 'strict_v2_resume_decisions_no_update'",
          )
          .pluck()
          .get() as string;
        db.exec('DROP TRIGGER strict_v2_resume_decisions_no_update');
        db.prepare(
          `UPDATE strict_v2_resume_decisions
           SET code = ?, decided_at = ?, receipt_bytes = ?, receipt_sha256 = ?
           WHERE root_id = ? AND request_id = ?`,
        ).run(
          changed.code,
          changed.decidedAt,
          Buffer.from(canonicalJson(changed)),
          canonicalJsonSha256(changed),
          approval.rootId,
          approval.requestId,
        );
        db.exec(trigger);
        db.close();

        reopened = new Database(path);
        prepareStrictV2Writer(reopened);
        expect(
          previewStrictV2(
            reopened,
            'root',
            compatibility,
            validateStrictV2History,
            readStrictV2AdmissionBudget,
            inputs().generations,
            validateStrictV2GenerationPolicy,
          ),
        ).toMatchObject({ replayValid: false, admissionAllowed: false });
        expect(() =>
          adaptVerifiedStrictV2GenerationHistory(reopened!, 'root', compatibility),
        ).toThrow();
        expect(() => replayExperimentalPersistedStrictV2Generations(reopened!, 'root')).toThrow();
        expect(() =>
          admitExperimentalStrictV2(reopened!, approval, inputs(), readStrictV2AdmissionBudget),
        ).toThrow();
        expect(snapshot(reopened)).toEqual(before);
        expect(sumRunningCaps(reopened)).toBe(2);
        expect(() => lookupStrictV2Admission(reopened!, 'root', approval.requestId)).toThrow(
          /provenance/,
        );
      } finally {
        if (db.open) db.close();
        if (reopened?.open) reopened.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});
