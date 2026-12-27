import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { publishStrictV2Drain } from '../../src/db/strict-v2-drain.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { adaptVerifiedStrictV2History } from '../../src/db/strict-v2-adapter-validated.js';
import { adaptVerifiedStrictV2GenerationHistory } from '../../src/db/strict-v2-adapter-generations.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { advanceTurn, createMachineState } from '../../src/engine/state-machine.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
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

function preview(db: Database.Database) {
  return previewStrictV2(
    db,
    'root',
    compatibility,
    validateStrictV2History,
    readStrictV2AdmissionBudget,
  );
}

describe('strict v2 transactional diagnostic preview', () => {
  it('reopens a real drained running root without releasing or authorizing its reservation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'strict-preview-drained-'));
    const path = join(dir, 'history.db');
    const { db, input } = strictV2InitialFixture(path);
    try {
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      publishStrictV2Drain(db, {
        rootId: 'root',
        generation: 1,
        workerPid: process.pid,
        processIdentity: 'test-process',
        handshakeNonceId: 'nonce',
        transportDrained: true,
      });
      const initial = preview(db);
      expect(initial).toMatchObject({
        eligible: false,
        admissionAllowed: false,
        replayValid: true,
        recordedSpendUsd: 0,
        lifetimeCapUsd: 2,
        remainingUsd: 2,
      });
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('running');
      db.close();
      const reopened = new Database(path);
      try {
        expect(preview(reopened)).toEqual(initial);
        const history = adaptVerifiedStrictV2History(reopened, 'root');
        expect(history.root.status).toBe('running');
        expect(validateStrictV2History(history, compatibility).ok).toBe(true);
        const verified = adaptVerifiedStrictV2GenerationHistory(reopened, 'root', compatibility, {
          replay: replayStrictV2Generations,
          verify: verifyStrictV2GenerationHistory,
        });
        expect(verified.state.status).toBe('running');
        expect(verified.state.attempts[0].state).toBe('drained');
        expect(verified.admissionAllowed).toBe(false);
      } finally {
        reopened.close();
      }
    } finally {
      if (db.open) db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a real drain with an unsettled dispatch', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const machine = createMachineState(
        input.snapshot.run.procedure,
        input.snapshot.run.root.profile,
        [],
      );
      machine.status = 'running';
      const turn = advanceTurn(machine)!;
      const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
      const writes = strictV2WorkerWrites({
        db,
        generation: 1,
        processIdentity: 'test-process',
        handshakeNonceId: 'nonce',
      });
      const write = (expectedRevision: number) => ({
        lease: { rootId: 'root', epoch: 1 },
        childId: 'child',
        expectedRevision,
      });
      writes.openTurn(
        owner,
        write(1),
        save(machine, 1),
        openStrictTurn(turn, () => 1),
      );
      writes.dispatchActor(owner, write(2), 0, 'call');
      publishStrictV2Drain(db, {
        rootId: 'root',
        generation: 1,
        workerPid: process.pid,
        processIdentity: 'test-process',
        handshakeNonceId: 'nonce',
        transportDrained: true,
      });
      expect(preview(db)).toMatchObject({
        replayValid: false,
        admissionAllowed: false,
        recordedSpendUsd: null,
      });
      expect(
        previewStrictV2(
          db,
          'root',
          compatibility,
          () => ({ ok: true, spendUsd: 0 }),
          readStrictV2AdmissionBudget,
        ),
      ).toMatchObject({ replayValid: false, recordedSpendUsd: null });
    } finally {
      db.close();
    }
  });

  it('does not trust a validator to establish compatibility or a drained attempt', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const accept = () => ({ ok: true as const, spendUsd: 0 });
      expect(
        previewStrictV2(db, 'root', compatibility, accept, readStrictV2AdmissionBudget).replayValid,
      ).toBe(false);
      publishStrictV2Drain(db, {
        rootId: 'root',
        generation: 1,
        workerPid: process.pid,
        processIdentity: 'test-process',
        handshakeNonceId: 'nonce',
        transportDrained: true,
      });
      expect(
        previewStrictV2(db, 'root', compatibility, accept, readStrictV2AdmissionBudget).replayValid,
      ).toBe(true);
      expect(
        previewStrictV2(
          db,
          'root',
          { ...compatibility, credentialScope: 'other' },
          accept,
          readStrictV2AdmissionBudget,
        ).replayValid,
      ).toBe(false);
    } finally {
      db.close();
    }
  });

  it('reopens actual clean history deterministically without authorizing admission', () => {
    const dir = mkdtempSync(join(tmpdir(), 'strict-preview-'));
    const path = join(dir, 'history.db');
    const { db, input } = strictV2InitialFixture(path);
    try {
      publishAcceptedActorHistory(db, input);
      const initial = preview(db);
      expect(initial).toMatchObject({
        eligible: false,
        admissionAllowed: false,
        replayValid: true,
        recordedSpendUsd: 0.000001,
        lifetimeCapUsd: 2,
        remainingUsd: 2 - 0.000001,
      });
      expect(initial.previewToken).toMatch(/^[0-9a-f]{64}$/);
      db.close();
      const reopened = new Database(path);
      try {
        expect(preview(reopened)).toEqual(initial);
      } finally {
        reopened.close();
      }
    } finally {
      if (db.open) db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('binds settings, compatibility, root revision, child revisions, and eligibility', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const initial = preview(db);
      setAppState(db, 'config.global_budget_usd', '40');
      const settings = preview(db);
      expect(settings.previewToken).not.toBe(initial.previewToken);
      expect(
        previewStrictV2(
          db,
          'root',
          { ...compatibility, credentialScope: 'different' },
          validateStrictV2History,
          readStrictV2AdmissionBudget,
        ).previewToken,
      ).not.toBe(settings.previewToken);
      expect(
        previewStrictV2(
          db,
          'root',
          compatibility,
          () => ({ ok: false, reason: 'no' }),
          readStrictV2AdmissionBudget,
        ).previewToken,
      ).not.toBe(settings.previewToken);
      db.exec(
        "UPDATE strict_v2_roots SET root_revision = root_revision + 1 WHERE root_id = 'root'",
      );
      const rootChanged = preview(db);
      expect(rootChanged.replayValid).toBe(false);
      expect(rootChanged.previewToken).not.toBe(settings.previewToken);
      db.exec(
        "UPDATE strict_v2_checkpoints SET child_revision = child_revision + 1 WHERE child_id = 'child'",
      );
      expect(preview(db).previewToken).not.toBe(rootChanged.previewToken);
    } finally {
      db.close();
    }
  });

  it('binds the caller-supplied budget reader and refuses a reader that writes', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const read = (budget: () => number) =>
        previewStrictV2(db, 'root', compatibility, validateStrictV2History, budget).previewToken;
      expect(read(() => 7)).toBe(read(() => 7));
      expect(read(() => 7)).not.toBe(read(() => 8));
      const failing = () => {
        throw new Error('no budget');
      };
      expect(read(failing)).toBe(read(failing));
      expect(read(failing)).not.toBe(read(() => 7));
      const before = db.prepare('SELECT key, value FROM app_state ORDER BY key').all();
      expect(() =>
        read(() => {
          setAppState(db, 'config.global_budget_usd', '9');
          throw new Error('no budget');
        }),
      ).toThrow(/budget reader changed the database/);
      expect(db.prepare('SELECT key, value FROM app_state ORDER BY key').all()).toEqual(before);
    } finally {
      db.close();
    }
  });

  it('binds the effective process budget without exposing invalid budget facts', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      setAppState(db, 'config.global_budget_usd', '40');
      vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', '10000');
      const baseline = preview(db);
      vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', '50');
      expect(preview(db).previewToken).toBe(baseline.previewToken);
      vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', '3');
      const lowered = preview(db);
      expect(lowered.previewToken).not.toBe(baseline.previewToken);
      vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', 'not-a-budget');
      const invalid = preview(db);
      expect(invalid.previewToken).not.toBe(lowered.previewToken);
      expect(invalid).toMatchObject({ eligible: false, admissionAllowed: false });
    } finally {
      vi.unstubAllEnvs();
      db.close();
    }
  });

  it.each([
    ['missing trigger', 'DROP TRIGGER strict_v2_resume_decisions_no_update'],
    ['missing index', 'DROP INDEX strict_v2_one_live_attempt'],
    [
      'replaced trigger',
      `DROP TRIGGER strict_v2_resume_decisions_no_update;
       CREATE TRIGGER strict_v2_resume_decisions_no_update BEFORE UPDATE ON strict_v2_resume_decisions
       BEGIN SELECT 1; END;`,
    ],
  ])('rejects %s and binds the damaged schema into the token', (_label, sql) => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const original = preview(db);
      expect(original.replayValid).toBe(true);
      db.exec(sql);
      const damaged = preview(db);
      expect(damaged).toMatchObject({
        replayValid: false,
        eligible: false,
        admissionAllowed: false,
        recordedSpendUsd: null,
        lifetimeCapUsd: null,
        remainingUsd: null,
      });
      expect(damaged.previewToken).not.toBe(original.previewToken);
      expect(preview(db)).toEqual(damaged);
    } finally {
      db.close();
    }
  });

  it.each([
    "UPDATE _migrations SET checksum = 'bad' WHERE version = 10",
    "INSERT OR REPLACE INTO _migrations (version, checksum) VALUES (16, 'bad')",
    'DROP TABLE strict_v2_attempts',
    'DROP TABLE strict_v2_spawn_capability_bindings',
    'DROP TABLE _migrations; CREATE TABLE _migrations (wrong TEXT)',
  ])('fails closed and binds invalid schema or markers: %s', (sql) => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const original = preview(db);
      db.pragma('foreign_keys = OFF');
      db.exec(sql);
      const damaged = preview(db);
      expect(damaged).toMatchObject({
        replayValid: false,
        admissionAllowed: false,
        recordedSpendUsd: null,
      });
      expect(damaged.previewToken).not.toBe(original.previewToken);
      expect(preview(db)).toEqual(damaged);
    } finally {
      db.close();
    }
  });

  it('rejects orphaned strict evidence outside the requested run family', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const original = preview(db);
      db.pragma('foreign_keys = OFF');
      db.prepare(
        `INSERT INTO strict_v2_attempts VALUES
         ('missing', 1, 42, 'identity', 'nonce', 'orphaned', 'start', 'end')`,
      ).run();
      db.pragma('foreign_keys = ON');
      const damaged = preview(db);
      expect(damaged).toMatchObject({
        replayValid: false,
        admissionAllowed: false,
        recordedSpendUsd: null,
      });
      expect(damaged.previewToken).not.toBe(original.previewToken);
    } finally {
      db.close();
    }
  });

  it.each([
    ['tampered cost', "UPDATE cost_events SET cost_usd = 0 WHERE id = 'call'"],
    [
      'extra child',
      "INSERT INTO runs (id, case_id, parent_run_id) VALUES ('ghost', 'case', 'root')",
    ],
    ['tampered transcript', "UPDATE transcripts SET content = 'forged' WHERE id = 'strict:call'"],
  ])('rejects %s rather than reporting verified monetary facts', (_label, sql) => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const previous = preview(db);
      db.exec(sql);
      const result = preview(db);
      expect(result).toMatchObject({
        eligible: false,
        admissionAllowed: false,
        replayValid: false,
        recordedSpendUsd: null,
        lifetimeCapUsd: null,
        remainingUsd: null,
      });
      expect(result.previewToken).not.toBe(previous.previewToken);
    } finally {
      db.close();
    }
  });

  it('rejects a persisted dispatch even with acknowledgement-like settings', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const machine = createMachineState(
        input.snapshot.run.procedure,
        input.snapshot.run.root.profile,
        [],
      );
      machine.status = 'running';
      const turn = advanceTurn(machine);
      if (!turn) throw new Error('Missing turn');
      const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
      const writes = strictV2WorkerWrites({
        db,
        generation: 1,
        processIdentity: 'test-process',
        handshakeNonceId: 'nonce',
      });
      const write = (expectedRevision: number) => ({
        lease: { rootId: 'root', epoch: 1 },
        childId: 'child',
        expectedRevision,
      });
      writes.openTurn(
        owner,
        write(1),
        save(machine, 1),
        openStrictTurn(turn, () => 1),
      );
      writes.dispatchActor(owner, write(2), 0, 'call');
      setAppState(db, 'config.acknowledge_uncertain_charges', 'true');
      expect(preview(db)).toMatchObject({
        replayValid: false,
        eligible: false,
        admissionAllowed: false,
      });
    } finally {
      db.close();
    }
  });

  it('binds each persisted child revision independently', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      input.snapshot.run.root.n_runs = 2;
      input.snapshot.run.children[0].n_runs = 2;
      input.snapshot.run.children.push({ ...input.snapshot.run.children[0], id: 'child-two' });
      input.checkpoints.push({ ...structuredClone(input.checkpoints[0]), childId: 'child-two' });
      db.exec(
        "UPDATE runs SET n_runs = 2 WHERE id IN ('root', 'child'); INSERT INTO runs (id, case_id, parent_run_id, status, cost_cap_usd, n_runs) VALUES ('child-two', 'case', 'root', 'running', 2, 2)",
      );
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const original = preview(db);
      db.exec("UPDATE strict_v2_checkpoints SET child_revision = 2 WHERE child_id = 'child'");
      const first = preview(db);
      db.exec("UPDATE strict_v2_checkpoints SET child_revision = 1 WHERE child_id = 'child'");
      db.exec("UPDATE strict_v2_checkpoints SET child_revision = 2 WHERE child_id = 'child-two'");
      const second = preview(db);
      expect(first.previewToken).not.toBe(original.previewToken);
      expect(second.previewToken).not.toBe(original.previewToken);
      expect(first.previewToken).not.toBe(second.previewToken);
      expect(first.eligible).toBe(false);
      expect(second.eligible).toBe(false);
    } finally {
      db.close();
    }
  });

  it('reuses a caller-owned transaction and sees its uncommitted settings', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      const original = preview(db);
      db.transaction(() => {
        setAppState(db, 'config.global_budget_usd', '35');
        expect(db.inTransaction).toBe(true);
        expect(preview(db).previewToken).not.toBe(original.previewToken);
        expect(db.inTransaction).toBe(true);
      })();
    } finally {
      db.close();
    }
  });

  it('uses one snapshot across validation, settings and evidence under a concurrent WAL write', () => {
    const dir = mkdtempSync(join(tmpdir(), 'strict-preview-snapshot-'));
    const path = join(dir, 'history.db');
    const { db, input } = strictV2InitialFixture(path);
    try {
      publishAcceptedActorHistory(db, input);
      setAppState(db, 'config.global_budget_usd', '40');
      const before = preview(db);
      const other = new Database(path);
      try {
        const concurrent = previewStrictV2(
          db,
          'root',
          compatibility,
          (history, binding) => {
            setAppState(other, 'config.global_budget_usd', '60');
            return validateStrictV2History(history, binding);
          },
          readStrictV2AdmissionBudget,
        );
        expect(concurrent).toEqual(before);
        expect(preview(db).previewToken).not.toBe(before.previewToken);
      } finally {
        other.close();
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects legacy and missing roots without fabricating spend', () => {
    const { db } = strictV2InitialFixture();
    try {
      expect(preview(db)).toMatchObject({
        replayValid: false,
        eligible: false,
        recordedSpendUsd: null,
      });
      expect(
        previewStrictV2(
          db,
          'missing',
          compatibility,
          validateStrictV2History,
          readStrictV2AdmissionBudget,
        ),
      ).toMatchObject({
        replayValid: false,
        eligible: false,
        recordedSpendUsd: null,
      });
    } finally {
      db.close();
    }
  });
});
