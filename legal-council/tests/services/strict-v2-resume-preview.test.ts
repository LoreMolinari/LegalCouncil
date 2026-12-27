import { describe, expect, it } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { publishStrictV2Drain } from '../../src/db/strict-v2-drain.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { advanceTurn, createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import { computeResumePreview } from '../../src/services/resume-service.js';
import {
  prepareStrictV2MockResumePreview,
  prepareStrictV2ResumePreview,
} from '../../src/services/strict-v2-resume-preview.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

function mockFixture() {
  const fixture = strictV2InitialFixture();
  Object.assign(fixture.input.snapshot.run.provider, {
    provider: 'mock',
    baseUrl: '',
    model: 'mock',
    credentialScope: '',
  });
  fixture.input.snapshot.pricing.inputUsdPerMillion = 0;
  fixture.input.snapshot.pricing.outputUsdPerMillion = 0;
  fixture.input.snapshot.run.pricing = { ...fixture.input.snapshot.pricing };
  return fixture;
}

function drain(fixture: ReturnType<typeof mockFixture>) {
  strictV2Write(fixture.db, () => createStrictV2InitialHistory(fixture.db, fixture.input));
  publishStrictV2Drain(fixture.db, {
    rootId: 'root',
    generation: 1,
    workerPid: process.pid,
    processIdentity: 'test-process',
    handshakeNonceId: 'nonce',
    transportDrained: true,
  });
}

describe('internal strict v2 mock resume preparation', () => {
  it('replays a clean boundary without writes or public eligibility', () => {
    const fixture = mockFixture();
    try {
      drain(fixture);
      const before = fixture.db.prepare('SELECT total_changes()').pluck().get();
      const preview = prepareStrictV2MockResumePreview(fixture.db, 'root');
      expect(preview).toMatchObject({
        eligible: false,
        admissionAllowed: false,
        replayValid: true,
        cleanBoundary: true,
        recordedSpendUsd: 0,
        lifetimeCapUsd: 2,
        remainingUsd: 2,
      });
      expect(preview.previewToken).toMatch(/^[0-9a-f]{64}$/);
      expect(prepareStrictV2MockResumePreview(fixture.db, 'root')).toEqual(preview);
      expect(computeResumePreview(fixture.db, 'root')).toMatchObject({
        eligible: false,
        previewToken: null,
      });
      expect(fixture.db.prepare('SELECT total_changes()').pluck().get()).toBe(before);
    } finally {
      fixture.db.close();
    }
  });

  it('rejects active, missing, and non-mock histories', () => {
    const active = mockFixture();
    const nonMock = strictV2InitialFixture();
    try {
      strictV2Write(active.db, () => createStrictV2InitialHistory(active.db, active.input));
      expect(prepareStrictV2MockResumePreview(active.db, 'root').cleanBoundary).toBe(false);
      expect(prepareStrictV2MockResumePreview(active.db, 'missing').cleanBoundary).toBe(false);
      expect(prepareStrictV2MockResumePreview(nonMock.db, 'root').cleanBoundary).toBe(false);
      drain(nonMock);
      expect(prepareStrictV2MockResumePreview(nonMock.db, 'root')).toMatchObject({
        replayValid: false,
        cleanBoundary: false,
        recordedSpendUsd: null,
      });
    } finally {
      active.db.close();
      nonMock.db.close();
    }
  });

  it('rejects a drained attempt with an unsettled call', () => {
    const fixture = mockFixture();
    try {
      strictV2Write(fixture.db, () => createStrictV2InitialHistory(fixture.db, fixture.input));
      const machine = createMachineState(
        fixture.input.snapshot.run.procedure,
        fixture.input.snapshot.run.root.profile,
        [],
      );
      machine.status = 'running';
      const turn = advanceTurn(machine);
      if (!turn) throw new Error('Missing turn');
      const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
      const writes = strictV2WorkerWrites({
        db: fixture.db,
        generation: 1,
        processIdentity: owner.processIdentity,
        handshakeNonceId: owner.handshakeId,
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
      publishStrictV2Drain(fixture.db, {
        rootId: 'root',
        generation: 1,
        workerPid: process.pid,
        processIdentity: owner.processIdentity,
        handshakeNonceId: owner.handshakeId,
        transportDrained: true,
      });
      expect(prepareStrictV2MockResumePreview(fixture.db, 'root')).toMatchObject({
        replayValid: false,
        cleanBoundary: false,
        recordedSpendUsd: null,
      });
    } finally {
      fixture.db.close();
    }
  });

  it('invalidates tokens on settings changes and rejects corrupted evidence', () => {
    const fixture = mockFixture();
    try {
      drain(fixture);
      const initial = prepareStrictV2MockResumePreview(fixture.db, 'root');
      setAppState(fixture.db, 'config.global_budget_usd', '40');
      const changed = prepareStrictV2MockResumePreview(fixture.db, 'root');
      expect(changed.cleanBoundary).toBe(true);
      expect(changed.previewToken).not.toBe(initial.previewToken);
      fixture.db.exec(
        "UPDATE strict_v2_roots SET root_revision = root_revision + 1 WHERE root_id = 'root'",
      );
      const corrupted = prepareStrictV2MockResumePreview(fixture.db, 'root');
      expect(corrupted).toMatchObject({
        replayValid: false,
        cleanBoundary: false,
        recordedSpendUsd: null,
      });
      expect(corrupted.previewToken).not.toBe(changed.previewToken);
    } finally {
      fixture.db.close();
    }
  });
});

describe('internal strict v2 resume preparation', () => {
  it('replays real stored non-mock history only with matching compatibility', () => {
    const fixture = strictV2InitialFixture();
    const compatibility = {
      engineRevision: 'strict-worker-v1' as const,
      pricingVersion: 'token-v1' as const,
      credentialScope: 'account:1',
    };
    try {
      drain(fixture);
      const before = fixture.db.prepare('SELECT total_changes()').pluck().get();
      const preview = prepareStrictV2ResumePreview(fixture.db, 'root', compatibility);
      expect(preview).toMatchObject({
        eligible: false,
        admissionAllowed: false,
        replayValid: true,
        cleanBoundary: true,
        recordedSpendUsd: 0,
        lifetimeCapUsd: 2,
      });
      expect(preview.previewToken).toMatch(/^[0-9a-f]{64}$/);
      expect(prepareStrictV2ResumePreview(fixture.db, 'root', compatibility)).toEqual(preview);
      expect(
        prepareStrictV2ResumePreview(fixture.db, 'root', {
          ...compatibility,
          credentialScope: 'other-account',
        }),
      ).toMatchObject({ eligible: false, admissionAllowed: false, cleanBoundary: false });
      expect(fixture.db.prepare('SELECT total_changes()').pluck().get()).toBe(before);
    } finally {
      fixture.db.close();
    }
  });
});
