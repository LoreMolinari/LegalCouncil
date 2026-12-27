import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiServer } from '../../src/api/server.js';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { publishStrictV2Drain } from '../../src/db/strict-v2-drain.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { findProcedure } from '../../src/services/run-setup.js';
import * as exitWorker from '../../src/services/strict-v2-exit.js';
import {
  previewExperimentalMockResume,
  startExperimentalMockResume,
} from '../../src/services/strict-v2-resume-integration.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('experimental pre-spawn safety boundary', () => {
  it('does not expose resume routes or alter state through the API', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'resume-pre-spawn-'));
    const { db, input } = strictV2InitialFixture(join(directory, 'run.db'));
    const token = 'a'.repeat(64);
    const api = createApiServer({ db, token, logger: () => {} });
    try {
      vi.stubEnv('LC_CONFIG_DEFAULT_PROVIDER', 'mock');
      vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', '50');
      const procedure = structuredClone(findProcedure('civil_ordinary'));
      input.snapshot.run.root.procedure_id = procedure.id;
      input.snapshot.run.root.procedure_version = procedure.version;
      input.snapshot.run.children[0].procedure_id = procedure.id;
      input.snapshot.run.children[0].procedure_version = procedure.version;
      input.snapshot.run.procedure = procedure;
      Object.assign(input.snapshot.run.provider, {
        provider: 'mock',
        baseUrl: '',
        model: 'mock',
        credentialScope: '',
      });
      input.snapshot.pricing.inputUsdPerMillion = 0;
      input.snapshot.pricing.outputUsdPerMillion = 0;
      input.snapshot.run.pricing = { ...input.snapshot.pricing };
      const machine = createMachineState(procedure, input.snapshot.run.root.profile, []);
      machine.status = 'running';
      input.checkpoints[0].machine = save(machine, 0);
      db.prepare(
        "UPDATE runs SET procedure_id = ?, procedure_version = ? WHERE id IN ('root', 'child')",
      ).run(procedure.id, String(procedure.version));
      setAppState(db, 'config.default_provider', 'mock');
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      publishStrictV2Drain(db, {
        rootId: 'root',
        generation: 1,
        workerPid: process.pid,
        processIdentity: 'test-process',
        handshakeNonceId: 'nonce',
        transportDrained: true,
      });

      const preview = previewExperimentalMockResume(db, 'root');
      expect(preview).toMatchObject({ eligible: true, generation: 2, lifetimeCapUsd: 2 });
      if (!preview.previewToken) throw new Error('Expected an experimental preview token');
      const approval = {
        requestId: 'experimental-request',
        previewToken: preview.previewToken,
        approvedCapUsd: 2,
        confirmCost: true as const,
        acknowledgeUncertainCharges: true as const,
      };
      const beforeRuns = db.prepare('SELECT * FROM runs ORDER BY id').all();
      const beforeAttempts = db.prepare('SELECT * FROM strict_v2_attempts').all();
      const beforeJournal = db.prepare('SELECT * FROM strict_v2_journal').all();
      const beforeCap = sumRunningCaps(db);
      const spawn = vi.spyOn(exitWorker, 'spawnStrictV2HandshakenExitWorker');
      const base = `${(await api.listen(0, '127.0.0.1')).url}/api/v1/runs/root`;
      const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
      const publicPreview = await fetch(`${base}/resume-preview`, { headers });
      expect(publicPreview.status).toBe(404);
      const response = await fetch(`${base}/resume`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          protocol_version: 1,
          run_id: 'root',
          request_id: 'public-request',
          preview_token: approval.previewToken,
          approved_cap_usd: approval.approvedCapUsd,
          confirm_cost: true,
          acknowledge_uncertain_charges: true,
        }),
      });
      expect(response.status).toBe(404);
      expect(spawn).not.toHaveBeenCalled();
      expect(db.prepare('SELECT * FROM runs ORDER BY id').all()).toEqual(beforeRuns);
      expect(db.prepare('SELECT * FROM strict_v2_attempts').all()).toEqual(beforeAttempts);
      expect(db.prepare('SELECT * FROM strict_v2_journal').all()).toEqual(beforeJournal);
      expect(sumRunningCaps(db)).toBe(beforeCap);

      const refreshedPreview = previewExperimentalMockResume(db, 'root');
      expect(refreshedPreview.eligible).toBe(true);
      if (!refreshedPreview.previewToken) throw new Error('Expected a refreshed preview token');
      approval.previewToken = refreshedPreview.previewToken;
      const observations: Array<{
        intent: unknown;
        decision: unknown;
        attempts: unknown[];
      }> = [];
      spawn.mockImplementation(() => {
        observations.push({
          intent: db
            .prepare('SELECT request_id FROM strict_v2_startup_intents WHERE root_id = ?')
            .get('root'),
          decision: db
            .prepare(
              'SELECT decision FROM strict_v2_resume_decisions WHERE root_id = ? AND request_id = ?',
            )
            .get('root', approval.requestId),
          attempts: db.prepare('SELECT * FROM strict_v2_attempts').all(),
        });
        throw new Error('Test stops before process creation');
      });
      const result = await startExperimentalMockResume(db, 'root', approval, new LaunchRegistry());
      expect(result.status).toBe('outcome_unknown');
      if (result.status !== 'outcome_unknown') throw new Error('Expected unknown startup');
      await result.done;
      expect(observations).toHaveLength(1);
      if (observations[0].decision === undefined) {
        expect(observations[0].intent).toEqual({ request_id: approval.requestId });
        expect(observations[0].attempts).toEqual(beforeAttempts);
      } else {
        expect(observations[0].decision).toEqual({ decision: 'accepted' });
      }
      expect(sumRunningCaps(db)).toBe(beforeCap);
    } finally {
      await api.close();
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
