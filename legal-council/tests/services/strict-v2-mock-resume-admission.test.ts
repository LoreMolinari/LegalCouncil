import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { publishStrictV2Drain } from '../../src/db/strict-v2-drain.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { advanceTurn, createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import { computeResumePreview } from '../../src/services/resume-service.js';
import { findProcedure } from '../../src/services/run-setup.js';
import { admitStrictV2MockResumeExperiment } from '../../src/services/strict-v2-mock-resume-admission.js';
import { prepareStrictV2MockResumePreview } from '../../src/services/strict-v2-resume-preview.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const owner = {
  generation: 2,
  processIdentity: 'experimental-owner',
  handshakeNonceId: 'experimental-nonce',
};

function fixture(options: { mock?: boolean; procedureChanged?: boolean; drain?: boolean } = {}) {
  const result = strictV2InitialFixture();
  const { db, input } = result;
  const procedure = structuredClone(findProcedure('civil_ordinary'));
  if (options.procedureChanged) procedure.label_it += ' changed';
  input.snapshot.run.root.procedure_id = procedure.id;
  input.snapshot.run.root.procedure_version = procedure.version;
  input.snapshot.run.children[0].procedure_id = procedure.id;
  input.snapshot.run.children[0].procedure_version = procedure.version;
  input.snapshot.run.procedure = procedure;
  const machine = createMachineState(procedure, input.snapshot.run.root.profile, []);
  machine.status = 'running';
  input.checkpoints[0].machine = save(machine, 0);
  db.prepare(
    "UPDATE runs SET procedure_id = ?, procedure_version = ? WHERE id IN ('root', 'child')",
  ).run(procedure.id, String(procedure.version));
  if (options.mock !== false) {
    Object.assign(input.snapshot.run.provider, {
      provider: 'mock',
      baseUrl: '',
      model: 'mock',
      credentialScope: '',
    });
    input.snapshot.pricing.inputUsdPerMillion = 0;
    input.snapshot.pricing.outputUsdPerMillion = 0;
    input.snapshot.run.pricing = { ...input.snapshot.pricing };
  }
  setAppState(db, 'config.default_provider', 'mock');
  strictV2Write(db, () => createStrictV2InitialHistory(db, input));
  if (options.drain !== false) drain(result);
  return result;
}

function drain(fixture: ReturnType<typeof strictV2InitialFixture>) {
  publishStrictV2Drain(fixture.db, {
    rootId: 'root',
    generation: 1,
    workerPid: process.pid,
    processIdentity: 'test-process',
    handshakeNonceId: 'nonce',
    transportDrained: true,
  });
}

function approval(db: ReturnType<typeof strictV2InitialFixture>['db']) {
  return {
    version: 2 as const,
    rootId: 'root',
    requestId: 'mock-admission',
    previewToken: prepareStrictV2MockResumePreview(db, 'root').previewToken,
    approvedCapUsd: 2,
    confirmCost: true as const,
    acknowledgeUncertainCharges: true as const,
  };
}

function counts(db: ReturnType<typeof strictV2InitialFixture>['db']) {
  return ['strict_v2_attempts', 'strict_v2_journal', 'strict_v2_resume_decisions'].map((table) =>
    db.prepare(`SELECT count(*) FROM ${table}`).pluck().get(),
  );
}

beforeEach(() => {
  vi.stubEnv('LC_CONFIG_DEFAULT_PROVIDER', 'mock');
  vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', '50');
});

afterEach(() => vi.unstubAllEnvs());

describe('experimental mock resume admission service', () => {
  it('records one retained-cap admission without authorizing execution or public eligibility', () => {
    const { db } = fixture();
    try {
      const terms = approval(db);
      expect(prepareStrictV2MockResumePreview(db, 'root')).toMatchObject({
        cleanBoundary: true,
        eligible: false,
        admissionAllowed: false,
      });
      const first = admitStrictV2MockResumeExperiment(db, terms, owner);
      expect(first).toMatchObject({
        replayed: false,
        executionAuthorized: false,
        receipt: { decision: 'accepted', generation: 2 },
      });
      expect(sumRunningCaps(db)).toBe(2);
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(2);
      vi.stubEnv('LC_CONFIG_DEFAULT_PROVIDER', 'openai');
      expect(admitStrictV2MockResumeExperiment(db, terms, owner)).toEqual({
        replayed: true,
        receipt: first.receipt,
        executionAuthorized: false,
      });
      expect(() =>
        admitStrictV2MockResumeExperiment(db, { ...terms, approvedCapUsd: 1 }, owner),
      ).toThrow(/approval conflict/);
      expect(computeResumePreview(db, 'root')).toMatchObject({ eligible: false });
      expect(sumRunningCaps(db)).toBe(2);
    } finally {
      db.close();
    }
  });

  it('records stale-token, cap-mismatch, and budget refusals without adding an attempt', () => {
    const { db } = fixture();
    try {
      const stale = approval(db);
      setAppState(db, 'config.global_budget_usd', '40');
      const before = counts(db);
      expect(admitStrictV2MockResumeExperiment(db, stale, owner).receipt.code).toBe(
        'stale_preview',
      );
      expect(
        admitStrictV2MockResumeExperiment(
          db,
          { ...approval(db), requestId: 'wrong-cap', approvedCapUsd: 1 },
          owner,
        ).receipt.code,
      ).toBe('invalid_eligibility');
      vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', '1');
      expect(
        admitStrictV2MockResumeExperiment(db, { ...approval(db), requestId: 'budget' }, owner)
          .receipt.code,
      ).toBe('budget_exceeded');
      expect(counts(db)).toEqual([before[0], before[1], 3]);
      expect(sumRunningCaps(db)).toBe(2);
    } finally {
      db.close();
    }
  });

  it('refuses active and non-mock histories and an unsettled dispatch', () => {
    const active = fixture({ drain: false });
    const nonMock = fixture({ mock: false });
    const unsettled = fixture({ drain: false });
    try {
      const machine = createMachineState(
        unsettled.input.snapshot.run.procedure,
        unsettled.input.snapshot.run.root.profile,
        [],
      );
      machine.status = 'running';
      const turn = advanceTurn(machine);
      if (!turn) throw new Error('Missing turn');
      const identity = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
      const writes = strictV2WorkerWrites({
        db: unsettled.db,
        generation: 1,
        processIdentity: identity.processIdentity,
        handshakeNonceId: identity.handshakeId,
      });
      const write = (expectedRevision: number) => ({
        lease: { rootId: 'root', epoch: 1 },
        childId: 'child',
        expectedRevision,
      });
      writes.openTurn(
        identity,
        write(1),
        save(machine, 1),
        openStrictTurn(turn, () => 1),
      );
      writes.dispatchActor(identity, write(2), 0, 'unsettled-call');
      drain(unsettled);
      for (const current of [active, nonMock, unsettled]) {
        expect(prepareStrictV2MockResumePreview(current.db, 'root').cleanBoundary).toBe(false);
        const before = counts(current.db);
        expect(
          admitStrictV2MockResumeExperiment(current.db, approval(current.db), owner),
        ).toMatchObject({
          executionAuthorized: false,
          receipt: { decision: 'rejected', code: 'invalid_eligibility' },
        });
        expect(counts(current.db)).toEqual([before[0], before[1], 1]);
      }
    } finally {
      active.db.close();
      nonMock.db.close();
      unsettled.db.close();
    }
  });

  it('fails closed on changed provider, procedure, generation, and malformed budget', () => {
    const changedProcedure = fixture({ procedureChanged: true });
    const current = fixture();
    try {
      const before = counts(current.db);
      vi.stubEnv('LC_CONFIG_DEFAULT_PROVIDER', 'openai');
      expect(() =>
        admitStrictV2MockResumeExperiment(current.db, approval(current.db), owner),
      ).toThrow(/configuration unavailable/);
      vi.stubEnv('LC_CONFIG_DEFAULT_PROVIDER', 'mock');
      expect(() =>
        admitStrictV2MockResumeExperiment(current.db, approval(current.db), {
          ...owner,
          generation: 3,
        }),
      ).toThrow(/history incompatible/);
      vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', 'invalid');
      expect(() =>
        admitStrictV2MockResumeExperiment(current.db, approval(current.db), owner),
      ).toThrow(/budget/i);
      vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', '50');
      expect(prepareStrictV2MockResumePreview(changedProcedure.db, 'root').cleanBoundary).toBe(
        true,
      );
      expect(() =>
        admitStrictV2MockResumeExperiment(
          changedProcedure.db,
          approval(changedProcedure.db),
          owner,
        ),
      ).toThrow(/history incompatible/);
      expect(counts(current.db)).toEqual(before);
      expect(counts(changedProcedure.db)[2]).toBe(0);
    } finally {
      current.db.close();
      changedProcedure.db.close();
    }
  });

  it('rolls back reservation, generation, journal, and decision on write failure', () => {
    const { db } = fixture();
    try {
      const terms = approval(db);
      const before = counts(db);
      db.exec(`CREATE TRIGGER mock_admission_abort AFTER INSERT ON strict_v2_resume_decisions
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
      expect(() => admitStrictV2MockResumeExperiment(db, terms, owner)).toThrow(/injected failure/);
      expect(counts(db)).toEqual(before);
      expect(sumRunningCaps(db)).toBe(2);
      expect(db.prepare('SELECT active_generation FROM strict_v2_roots').pluck().get()).toBe(1);
    } finally {
      db.close();
    }
  });
});
