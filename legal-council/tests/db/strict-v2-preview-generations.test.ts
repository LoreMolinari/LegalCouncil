import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { adaptVerifiedStrictV2GenerationHistory } from '../../src/db/strict-v2-adapter-generations.js';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import { publishStrictV2Drain } from '../../src/db/strict-v2-drain.js';
import { appendStrictV2Event } from '../../src/db/strict-v2-journal.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { createStrictV2Store, createStrictV2WorkerStore } from '../../src/db/strict-v2-store.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import {
  initialStrictV2Replay,
  validateStrictV2ActiveHistory,
} from '../../src/engine/strict-validator-v2.js';
import { replayStrictV2Event } from '../../src/engine/strict-validator-v2-replay.js';
import { advanceTurn, createMachineState } from '../../src/engine/state-machine.js';
import { save, toMachine } from '../../src/engine/strict-worker-state.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import type { StrictV2GenerationPolicy } from '../../src/types/strict-v2-replay-contract.js';
import { strictV2Decode } from '../../src/types/strict-v2-canonical.js';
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
const generations = { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory };

function preview(db: Database.Database) {
  return previewStrictV2(
    db,
    'root',
    compatibility,
    validateStrictV2History,
    readStrictV2AdmissionBudget,
    generations,
    validateStrictV2GenerationPolicy,
  );
}

function admit(db: Database.Database, generation: number) {
  const current = preview(db);
  return admitExperimentalStrictV2(
    db,
    {
      version: 2,
      rootId: 'root',
      requestId: `request-${generation}`,
      previewToken: current.previewToken,
      approvedCapUsd: 2,
      confirmCost: true,
      acknowledgeUncertainCharges: true,
    },
    {
      compatibility,
      validate: validateStrictV2History,
      generations,
      validateGenerations: validateStrictV2GenerationPolicy,
      owner: { processIdentity: `owner-${generation}`, handshakeNonceId: `nonce-${generation}` },
      operationId: `resume-${generation}`,
    },
    readStrictV2AdmissionBudget,
  );
}

function endGeneration(db: Database.Database, generation: number) {
  strictV2Write(db, () => {
    const base = {
      rootId: 'root',
      generation,
      workerPid: process.pid,
      processIdentity: `owner-${generation}`,
      handshakeNonceId: `nonce-${generation}`,
      createdAt: 'later',
    };
    appendStrictV2Event(
      db,
      {
        ...base,
        operationId: `drain-${generation}`,
        kind: 'drain',
        arguments: { state: 'drained' },
      },
      null,
    );
    appendStrictV2Event(
      db,
      { ...base, operationId: `error-${generation}`, kind: 'error', arguments: {} },
      null,
    );
    db.prepare(
      "UPDATE strict_v2_attempts SET state = 'draining' WHERE root_id = ? AND generation = ?",
    ).run('root', generation);
    db.prepare(
      "UPDATE strict_v2_attempts SET state = 'drained', ended_at = 'later' WHERE root_id = ? AND generation = ?",
    ).run('root', generation);
    db.prepare("UPDATE runs SET status = 'errored' WHERE id = 'root'").run();
  });
}

describe('multi-generation diagnostic preview', () => {
  it('requires a generation-aware policy and rejects policy failure or mutation', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      admit(db, 2);
      endGeneration(db, 2);
      const policy =
        (result: unknown): StrictV2GenerationPolicy =>
        () =>
          result as { ok: boolean; spendUsd?: number };
      for (const candidate of [
        undefined,
        policy({ ok: false }),
        policy({ ok: true, spendUsd: 0 }),
        policy({ ok: true, spendUsd: NaN }),
        policy(undefined),
        () => {
          throw new Error('policy');
        },
        (history) => {
          history.root.spendUsd = 0;
          return { ok: true, spendUsd: 0 };
        },
      ] satisfies (StrictV2GenerationPolicy | undefined)[]) {
        expect(
          previewStrictV2(
            db,
            'root',
            compatibility,
            validateStrictV2History,
            readStrictV2AdmissionBudget,
            generations,
            candidate,
          ),
        ).toMatchObject({ replayValid: false, recordedSpendUsd: null, eligible: false });
      }
      expect(
        previewStrictV2(
          db,
          'root',
          compatibility,
          validateStrictV2History,
          readStrictV2AdmissionBudget,
          generations,
          validateStrictV2GenerationPolicy,
        ),
      ).toMatchObject({ replayValid: true, recordedSpendUsd: 0.000001 });
    } finally {
      db.close();
    }
  });

  it('applies the generation policy to every active store read', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      admit(db, 2);
      const replay = {
        initial: initialStrictV2Replay,
        replay: replayStrictV2Event,
        validate: validateStrictV2ActiveHistory,
        generations,
        validateGenerations: () => ({ ok: false }),
      };
      const rejected = createStrictV2Store(
        db,
        compatibility,
        validateStrictV2ActiveHistory,
        replay,
      );
      expect(() => rejected.load('root')).toThrow();
      expect(() => rejected.readTranscript('child')).toThrow();
      expect(() => rejected.readCostEvents('child')).toThrow();
      const missing = createStrictV2Store(db, compatibility, validateStrictV2ActiveHistory, {
        ...replay,
        validateGenerations: undefined,
      });
      expect(() => missing.load('root')).toThrow();
      const accepted = createStrictV2Store(db, compatibility, validateStrictV2ActiveHistory, {
        ...replay,
        validateGenerations: validateStrictV2GenerationPolicy,
      });
      expect(accepted.load('root')).toMatchObject({ recordedSpendUsd: 0.000001 });
    } finally {
      db.close();
    }
  });

  it('blocks in-flight settlement when its generation policy rejects the dispatch', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      input.snapshot.run.procedure.phases[0].turns.push({
        actor: 'a',
        act: 'reply',
        when: 'true',
      });
      const machine = createMachineState(
        input.snapshot.run.procedure,
        input.snapshot.run.root.profile,
        [],
      );
      machine.status = 'running';
      input.checkpoints[0].machine = save(machine, 0);
      publishAcceptedActorHistory(db, input);
      admit(db, 2);
      const owner = { pid: process.pid, processIdentity: 'owner-2', handshakeId: 'nonce-2' };
      const options = {
        db,
        generation: 2,
        processIdentity: owner.processIdentity,
        handshakeNonceId: owner.handshakeId,
      };
      const writes = strictV2WorkerWrites(options);
      const current = adaptVerifiedStrictV2GenerationHistory(
        db,
        'root',
        compatibility,
        generations,
      );
      const checkpoint = strictV2Decode(current.history.children[0].checkpoint);
      const restored = toMachine(
        input.snapshot.run,
        checkpoint as (typeof input.checkpoints)[number],
      );
      const turn = advanceTurn(restored);
      if (!turn) throw new Error('Missing second turn');
      const lease = { rootId: 'root', epoch: 2 };
      writes.openTurn(
        owner,
        { lease, childId: 'child', expectedRevision: 5 },
        save(restored, 2),
        openStrictTurn(turn, () => 2),
      );
      writes.dispatchActor(owner, { lease, childId: 'child', expectedRevision: 6 }, 0, 'call-2');
      const modes: string[] = [];
      const replay = {
        initial: initialStrictV2Replay,
        replay: replayStrictV2Event,
        validate: validateStrictV2ActiveHistory,
        generations,
        validateGenerations: ((history, binding, context) => {
          modes.push(context.mode);
          return context.mode === 'in-flight'
            ? { ok: false }
            : validateStrictV2GenerationPolicy(history, binding);
        }) satisfies StrictV2GenerationPolicy,
      };
      const store = createStrictV2WorkerStore(options, compatibility, owner, replay).store;
      expect(() =>
        store.actorFailed(
          { lease, childId: 'child', expectedRevision: 7 },
          0,
          'call-2',
          'failure',
          null,
        ),
      ).toThrow(/generation policy/);
      expect(modes).toContain('in-flight');
      expect(
        db
          .prepare(
            "SELECT count(*) FROM strict_v2_call_receipts WHERE call_id = 'call-2' AND phase = 'failure'",
          )
          .pluck()
          .get(),
      ).toBe(0);
    } finally {
      db.close();
    }
  });

  it('accepts a genuinely drained later generation while keeping the root running', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      admit(db, 2);
      publishStrictV2Drain(db, {
        rootId: 'root',
        generation: 2,
        workerPid: process.pid,
        processIdentity: 'owner-2',
        handshakeNonceId: 'nonce-2',
        transportDrained: true,
      });
      expect(preview(db)).toMatchObject({
        replayValid: true,
        eligible: false,
        admissionAllowed: false,
        recordedSpendUsd: 0.000001,
        lifetimeCapUsd: 2,
      });
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('running');
    } finally {
      db.close();
    }
  });

  it('reopens a clean boundary and permits another isolated admission', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-preview-generations-'));
    const path = join(directory, 'history.db');
    const fixture = strictV2InitialFixture(path);
    let db = fixture.db;
    try {
      publishAcceptedActorHistory(db, fixture.input);
      expect(admit(db, 2).receipt.generation).toBe(2);
      expect(preview(db)).toMatchObject({ replayValid: false, eligible: false });
      endGeneration(db, 2);
      const second = preview(db);
      expect(second).toMatchObject({
        replayValid: true,
        eligible: false,
        admissionAllowed: false,
        recordedSpendUsd: 0.000001,
        lifetimeCapUsd: 2,
        remainingUsd: 2 - 0.000001,
      });
      db.close();
      db = new Database(path);
      prepareStrictV2Writer(db);
      expect(preview(db)).toEqual(second);
      expect(admit(db, 3).receipt).toMatchObject({ decision: 'accepted', generation: 3 });
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('running');
    } finally {
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('fails closed on damaged evidence or a different credential scope', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      admit(db, 2);
      endGeneration(db, 2);
      const original = preview(db);
      expect(
        previewStrictV2(
          db,
          'root',
          { ...compatibility, credentialScope: 'different' },
          validateStrictV2History,
          readStrictV2AdmissionBudget,
          generations,
          validateStrictV2GenerationPolicy,
        ),
      ).toMatchObject({ replayValid: false, recordedSpendUsd: null });
      db.prepare("UPDATE transcripts SET content = 'tampered' WHERE id = 'strict:call'").run();
      const damaged = preview(db);
      expect(damaged).toMatchObject({ replayValid: false, recordedSpendUsd: null });
      expect(damaged.previewToken).not.toBe(original.previewToken);
      const rootBefore = db
        .prepare(
          "SELECT active_generation, root_revision, full_cap FROM strict_v2_roots WHERE root_id = 'root'",
        )
        .get();
      const runBefore = db
        .prepare("SELECT status, cost_cap_usd, owner_pid FROM runs WHERE id = 'root'")
        .get();
      const attemptsBefore = db
        .prepare("SELECT count(*) FROM strict_v2_attempts WHERE root_id = 'root'")
        .pluck()
        .get();
      expect(admit(db, 3)).toMatchObject({
        replayed: false,
        receipt: { decision: 'rejected', code: 'invalid_eligibility', generation: null },
      });
      expect(
        db
          .prepare(
            "SELECT active_generation, root_revision, full_cap FROM strict_v2_roots WHERE root_id = 'root'",
          )
          .get(),
      ).toEqual(rootBefore);
      expect(
        db.prepare("SELECT status, cost_cap_usd, owner_pid FROM runs WHERE id = 'root'").get(),
      ).toEqual(runBefore);
      expect(
        db.prepare("SELECT count(*) FROM strict_v2_attempts WHERE root_id = 'root'").pluck().get(),
      ).toBe(attemptsBefore);
      expect(
        db
          .prepare(
            "SELECT count(*) FROM strict_v2_resume_decisions WHERE root_id = 'root' AND request_id = 'request-3' AND decision = 'accepted'",
          )
          .pluck()
          .get(),
      ).toBe(0);
    } finally {
      db.close();
    }
  });

  it('checks persisted calls independently of the supplied generation verifier', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      admit(db, 2);
      endGeneration(db, 2);
      const verified = adaptVerifiedStrictV2GenerationHistory(
        db,
        'root',
        compatibility,
        generations,
      );
      const forged = {
        ...generations,
        verify: () => ({
          ...verified.state,
          calls: [],
          costs: [],
          transcripts: [],
        }),
      };
      db.exec('DROP TRIGGER strict_v2_call_receipts_no_delete');
      db.exec("DELETE FROM strict_v2_call_receipts WHERE phase = 'success'");
      expect(
        previewStrictV2(
          db,
          'root',
          compatibility,
          validateStrictV2History,
          readStrictV2AdmissionBudget,
          forged,
          validateStrictV2GenerationPolicy,
        ),
      ).toMatchObject({ replayValid: false, recordedSpendUsd: null });
    } finally {
      db.close();
    }
  });
});
