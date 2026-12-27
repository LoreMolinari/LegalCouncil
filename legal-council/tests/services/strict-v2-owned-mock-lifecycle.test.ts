import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import { canonicalJson } from '../../src/db/strict-v2-canonical.js';
import { claimStrictV2Execution } from '../../src/db/strict-v2-execution-claim.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { findProcedure } from '../../src/services/run-setup.js';
import { spawnStrictV2HandshakenExitWorker } from '../../src/services/strict-v2-exit.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const directories: string[] = [];
let nextRoot = 0;

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'lc-owned-mock-'));
  directories.push(directory);
  const path = join(directory, 'launch.db');
  const { db, input } = strictV2InitialFixture(path);
  const snapshot = structuredClone(input.snapshot);
  const root = snapshot.run.root;
  root.id = `owned-mock-${nextRoot++}`;
  const procedure = findProcedure('civil_ordinary');
  root.procedure_id = procedure.id;
  root.procedure_version = procedure.version;
  snapshot.run.procedure = procedure;
  snapshot.run.children[0] = { ...root, id: `${root.id}-1` };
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
      childId: `${root.id}-1`,
      revision: 1,
      machine: save(machine, 0),
      openTurn: null,
      terminal: null,
    },
  ];
  db.exec("DELETE FROM runs WHERE id IN ('child', 'root')");
  db.prepare(
    `INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs, axes_json,
      profile_json, cost_estimate_usd, cost_cap_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    root.id,
    root.case_id,
    root.procedure_id,
    String(root.procedure_version),
    root.n_runs,
    canonicalJson(root.axes),
    canonicalJson(root.profile),
    root.cost_estimate_usd,
    root.cost_cap_usd,
  );
  db.prepare(
    'INSERT INTO dossier (id, case_id, facts, issues, timeline, finalized) VALUES (?, ?, ?, ?, ?, 1)',
  ).run(
    snapshot.run.dossier.id,
    root.case_id,
    snapshot.run.dossier.facts,
    snapshot.run.dossier.issues,
    snapshot.run.dossier.timeline,
  );
  setAppState(db, 'config.global_budget_usd', '2');
  setAppState(db, 'config.default_provider', 'mock');
  return {
    db,
    path,
    rootId: root.id,
    prepared: {
      snapshot,
      checkpoints,
      expectedStoredCapUsd: root.cost_cap_usd,
    },
  };
}

function start(data: ReturnType<typeof fixture>, generation = 1) {
  const env = { ...process.env };
  delete env.LC_CONFIG_GLOBAL_BUDGET_USD;
  delete env.LC_CONFIG_DEFAULT_PROVIDER;
  return spawnStrictV2HandshakenExitWorker(
    { rootId: data.rootId, generation },
    process.execPath,
    [
      fileURLToPath(new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url)),
      fileURLToPath(new URL('../../src/services/strict-v2-supervised-child.ts', import.meta.url)),
    ],
    { env },
    5000,
    { databasePath: data.path, prepared: data.prepared },
    true,
  );
}

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('strict v2 owned mock lifecycle', () => {
  it('persists the same handoff evidence and retains the full reservation after drain', async () => {
    const data = fixture();
    const child = start(data);
    try {
      const evidence = await child.handshake;
      expect(await child.exited).toMatchObject({ handshakeNonceId: evidence.handshakeId });
      expect(
        data.db
          .prepare(
            'SELECT worker_pid, process_identity, handshake_nonce_id, state FROM strict_v2_attempts',
          )
          .get(),
      ).toEqual({
        worker_pid: evidence.pid,
        process_identity: evidence.processIdentity,
        handshake_nonce_id: evidence.handshakeId,
        state: 'drained',
      });
      expect(sumRunningCaps(data.db)).toBe(2);
    } finally {
      child.stop('SIGKILL');
      await child.exited;
      data.db.close();
    }
  }, 60000);

  it('does not reserve when another owner holds the execution claim', async () => {
    const data = fixture();
    const claim = claimStrictV2Execution(data.db, data.rootId);
    const child = start(data);
    try {
      await child.handshake;
      expect(await child.exited).toBeNull();
      expect(data.db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(0);
      expect(sumRunningCaps(data.db)).toBe(0);
      expect(() => claimStrictV2Execution(data.db, data.rootId)).toThrow();
    } finally {
      child.stop('SIGKILL');
      await child.exited;
      claim.release();
      data.db.close();
    }
  }, 60000);

  it('rejects a mismatched generation before acquiring or reserving', async () => {
    const data = fixture();
    const child = start(data, 2);
    try {
      await expect(child.handshake).rejects.toThrow();
      expect(await child.exited).toBeNull();
      expect(sumRunningCaps(data.db)).toBe(0);
      const claim = claimStrictV2Execution(data.db, data.rootId);
      claim.release();
    } finally {
      child.stop('SIGKILL');
      await child.exited;
      data.db.close();
    }
  }, 60000);

  it('retains an active reservation when publishing the drain fails', async () => {
    const data = fixture();
    data.db.exec(`CREATE TRIGGER owned_reject_drain BEFORE UPDATE OF state ON strict_v2_attempts
      BEGIN SELECT RAISE(ABORT, 'drain failed'); END`);
    const child = start(data);
    try {
      await child.handshake;
      expect(await child.exited).toBeNull();
      expect(data.db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('active');
      expect(sumRunningCaps(data.db)).toBe(2);
    } finally {
      child.stop('SIGKILL');
      await child.exited;
      data.db.close();
    }
  }, 60000);

  it('applies a queued stop before any mock dispatch and retains the reservation', async () => {
    const data = fixture();
    const child = start(data);
    try {
      expect(child.stop()).toBe(true);
      await child.handshake;
      expect(await child.exited).toBeNull();
      const checkpoint = data.db
        .prepare('SELECT checkpoint_bytes FROM strict_v2_checkpoints WHERE root_id = ?')
        .pluck()
        .get(data.rootId) as Buffer;
      expect(JSON.parse(checkpoint.toString()).terminal.status).toBe('stopped');
      expect(data.db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
      expect(sumRunningCaps(data.db)).toBe(2);
    } finally {
      child.stop('SIGKILL');
      await child.exited;
      data.db.close();
    }
  }, 60000);
});
