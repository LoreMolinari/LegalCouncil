import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { findProcedure } from '../../src/services/run-setup.js';
import * as exitWorker from '../../src/services/strict-v2-exit.js';
import * as startup from '../../src/services/strict-v2-startup-protocol.js';
import { superviseStrictV2MockLaunch } from '../../src/services/strict-v2-supervisor.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

afterEach(() => vi.restoreAllMocks());

it('does not attempt settlement after a rejected startup acknowledgement', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lc-v2-ack-settlement-'));
  const { db, input } = strictV2InitialFixture(join(directory, 'launch.db'));
  try {
    const snapshot = structuredClone(input.snapshot);
    const root = snapshot.run.root;
    const procedure = findProcedure('civil_ordinary');
    root.procedure_id = procedure.id;
    root.procedure_version = procedure.version;
    snapshot.run.children[0] = { ...root, id: `${root.id}-1` };
    snapshot.run.procedure = procedure;
    snapshot.run.provider = {
      ...snapshot.run.provider,
      provider: 'mock',
      model: 'mock',
      baseUrl: '',
      credentialScope: '',
    };
    snapshot.pricing.inputUsdPerMillion = 0;
    snapshot.pricing.outputUsdPerMillion = 0;
    snapshot.run.pricing = { ...snapshot.pricing };
    const machine = createMachineState(procedure, root.profile, root.axes);
    machine.status = 'running';
    const checkpoints = [
      {
        version: 1 as const,
        childId: snapshot.run.children[0]!.id,
        revision: 1,
        machine: save(machine, 0),
        openTurn: null,
        terminal: null,
      },
    ];
    const identity = {
      rootId: root.id,
      generation: 1,
      pid: process.pid,
      processIdentity: 'test-process',
      handshakeId: 'test-handshake',
    };
    const authorization = {
      rootId: root.id,
      generation: 1,
      workerPid: process.pid,
      processIdentity: identity.processIdentity,
      handshakeNonceId: identity.handshakeId,
    };
    vi.spyOn(exitWorker, 'spawnStrictV2HandshakenExitWorker').mockReturnValue({
      handshake: Promise.resolve(identity),
      exited: Promise.resolve(authorization),
      stop: () => true,
    });
    vi.spyOn(startup, 'strictV2StartupAcknowledgement').mockResolvedValue({
      status: 'rejected',
      code: 'budget_exceeded',
    });
    const settle = vi.spyOn(exitWorker, 'useStrictV2ExitAuthorization');
    const worker = superviseStrictV2MockLaunch(
      new LaunchRegistry(),
      db,
      { snapshot, checkpoints, expectedStoredCapUsd: root.cost_cap_usd },
      { settleAfterCleanExit: true },
    );
    expect(await worker.startup).toEqual({ status: 'rejected', code: 'budget_exceeded' });
    expect(await worker.done).toEqual({ status: 'reservation_retained', reason: 'child_exited' });
    expect(settle).not.toHaveBeenCalled();
    expect(db.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get()).toBe(0);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
