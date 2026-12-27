import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { readStrictV2DeadOwnerUncertainty } from '../../src/db/strict-v2-dead-owner-uncertainty.js';
import { publishStrictV2Drain } from '../../src/db/strict-v2-drain.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { appendStrictV2SettlementInterruption } from '../../src/db/strict-v2-settlement-interruption.js';
import { calculateCallCost } from '../../src/engine/providers/cost.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { freezeStrictV2ProxyPricing } from '../../src/engine/strict-v2-pricing.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { runStrictWorker } from '../../src/engine/strict-worker.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { startLaunch } from '../../src/services/run-launch.js';
import { recoverOrphanedRuns } from '../../src/services/run-recovery.js';
import { runOutputTokens } from '../../src/services/run-providers.js';
import { previewResume, refuseResume } from '../../src/services/run-resume.js';
import { findProcedure } from '../../src/services/run-setup.js';
import { deriveStrictProviderCredentialScope } from '../../src/services/strict-provider-credential-scope.js';
import * as exitWorker from '../../src/services/strict-v2-exit.js';
import { createStrictV2WorkerStore } from '../../src/services/strict-v2-experimental.js';
import { prepareStrictV2ResumePreview } from '../../src/services/strict-v2-resume-preview.js';
import { admitStrictV2ConfiguredPrespawn } from '../../src/services/strict-v2-configured-resume-admission.js';
import { superviseStrictV2PrespawnConfigured } from '../../src/services/strict-v2-prespawn-supervisor.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const launchChildPath = fileURLToPath(
  new URL('../../src/services/strict-v2-supervised-child.ts', import.meta.url),
);
const model = 'proxy-alias';
const key = 'configured-resume-crash-test-key';
const bound = { tokensPerByte: 1, framingTokens: 100 };

describe('configured supervised resume dispatch crash', () => {
  it('retains the reservation and refuses replay execution and a competing launch', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-configured-resume-crash-'));
    const requests: string[] = [];
    let receiveRequest!: () => void;
    const received = new Promise<void>((resolve) => {
      receiveRequest = resolve;
    });
    const server = http.createServer((request) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => (body += chunk));
      request.on('end', () => {
        requests.push(body);
        receiveRequest();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing server address');
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    const { db, input } = strictV2InitialFixture(join(directory, 'history.sqlite'));
    let workerPid: number | undefined;
    let workerExited = false;
    let done: Promise<unknown> | undefined;
    try {
      for (const name of [
        'LC_CONFIG_DEFAULT_PROVIDER',
        'LC_CONFIG_DEFAULT_MODEL',
        'LC_CONFIG_LITELLM_BASE_URL',
        'LC_CONFIG_GLOBAL_BUDGET_USD',
      ])
        vi.stubEnv(name, undefined);
      vi.stubEnv('LITELLM_API_KEY', key);
      const date = new Date().toISOString().slice(0, 10);
      const scope = deriveStrictProviderCredentialScope({
        provider: 'litellm',
        baseUrl,
        apiKey: key,
      });
      const policy = freezeStrictV2ProxyPricing({
        provider: 'litellm',
        model,
        validFrom: date,
        validThrough: date,
        maxInputTokens: 10000,
        maxOutputTokens: runOutputTokens(model),
        cacheMode: 'included-in-input-no-storage',
      });
      if (!policy.ok) throw new Error(policy.reason);
      const inputCost = calculateCallCost({
        modelId: model,
        pricingDate: date,
        usage: { inputTokens: policy.value.maxInputTokens, outputTokens: 0, source: 'estimate' },
      }).inputCost;
      const outputCost = calculateCallCost({
        modelId: model,
        pricingDate: date,
        usage: { inputTokens: 0, outputTokens: 1000000, source: 'estimate' },
      }).outputCost;
      const pricing = {
        version: 'token-v1' as const,
        inputUsdPerMillion: (inputCost * 1000000) / policy.value.maxInputTokens,
        outputUsdPerMillion: outputCost,
        policy: { ...policy.value },
      };
      input.snapshot.pricing = pricing;
      input.snapshot.run.pricing = pricing;
      input.snapshot.run.root.started_at = `${date}T00:00:00Z`;
      input.snapshot.run.children[0].started_at = `${date}T00:00:00Z`;
      const procedure = structuredClone(findProcedure('civil_ordinary'));
      for (const run of [input.snapshot.run.root, input.snapshot.run.children[0]]) {
        run.procedure_id = procedure.id;
        run.procedure_version = procedure.version;
      }
      input.snapshot.run.procedure = procedure;
      Object.assign(input.snapshot.run.provider, {
        provider: 'litellm',
        baseUrl,
        model,
        credentialScope: scope,
        maxTokens: runOutputTokens(model),
        maxTokensField: 'max_tokens',
        timeoutMs: 600000,
      });
      const machine = createMachineState(procedure, input.snapshot.run.root.profile, []);
      machine.status = 'running';
      input.checkpoints[0].machine = save(machine, 0);
      db.prepare(
        "UPDATE runs SET procedure_id = ?, procedure_version = ? WHERE id IN ('root', 'child')",
      ).run(procedure.id, String(procedure.version));
      for (const [setting, value] of [
        ['default_provider', 'litellm'],
        ['default_model', model],
        ['litellm_base_url', baseUrl],
        ['global_budget_usd', '2'],
      ])
        setAppState(db, `config.${setting}`, value);
      strictV2Write(db, () => createStrictV2InitialHistory(db, input));
      const binding = {
        engineRevision: 'strict-worker-v1' as const,
        pricingVersion: 'token-v1' as const,
        credentialScope: scope,
      };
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
      const first = await runStrictWorker({
        owner,
        lease: { rootId: 'root', epoch: 1 },
        ...store,
        boundedDispatch: bound,
        trusted: {
          validate: () => true,
          bind: () => ({
            prepare: () => {
              const body = '{}';
              return Object.freeze({
                body,
                bodySha256: createHash('sha256').update(body).digest('hex'),
                requestBytes: Buffer.byteLength(body),
                costUpperBoundUsd: null,
                proxyCostEstimateUsd: 0.001,
              });
            },
            callPrepared: async () => ({
              content: 'first',
              isAiGenerated: true,
              tokens: { input: 1, output: 0, total: 1, source: 'provider' },
              costUsd: pricing.inputUsdPerMillion / 1000000,
              costComplete: true,
            }),
            drain: async () => {},
          }),
        },
        interruptAfterCheckpoint: (checkpoint) => checkpoint.machine.turnsTaken === 1,
      });
      expect(first.status).toBe('interrupted');
      publishStrictV2Drain(db, {
        rootId: 'root',
        generation: 1,
        workerPid: owner.pid,
        processIdentity: owner.processIdentity,
        handshakeNonceId: owner.handshakeId,
        transportDrained: true,
      });
      strictV2Write(db, () => {
        appendStrictV2SettlementInterruption(
          db,
          {
            rootId: 'root',
            generation: 1,
            workerPid: owner.pid,
            processIdentity: owner.processIdentity,
            handshakeNonceId: owner.handshakeId,
          },
          new Date().toISOString(),
        );
        db.prepare("UPDATE runs SET status = 'errored' WHERE id = 'root'").run();
      });
      const preview = prepareStrictV2ResumePreview(db, 'root', binding);
      expect(preview.cleanBoundary).toBe(true);
      const approval = {
        version: 2 as const,
        rootId: 'root',
        requestId: 'configured-resume-crash',
        previewToken: preview.previewToken,
        approvedCapUsd: 2,
        confirmCost: true as const,
        acknowledgeUncertainCharges: true as const,
      };
      const admission = admitStrictV2ConfiguredPrespawn(db, approval, scope);
      if (admission.replayed || !admission.capability) throw new Error('Admission failed');
      const control = superviseStrictV2PrespawnConfigured(
        db,
        { rootId: 'root', generation: 2 },
        admission.capability,
        scope,
        bound,
      );
      done = control.done;
      await control.ready;
      await Promise.race([
        received,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Provider request timed out')), 15000),
        ),
      ]);
      const attempt = db
        .prepare('SELECT worker_pid, state FROM strict_v2_attempts WHERE generation = 2')
        .get() as { worker_pid: number; state: string };
      workerPid = attempt.worker_pid;
      expect(attempt.state).toBe('active');
      expect(workerPid).not.toBe(process.pid);
      expect(requests).toHaveLength(1);
      expect(
        db.prepare('SELECT generation, phase FROM strict_v2_call_receipts ORDER BY rowid').all(),
      ).toEqual([
        { generation: 1, phase: 'dispatch' },
        { generation: 1, phase: 'success' },
        { generation: 2, phase: 'dispatch' },
      ]);
      expect(process.kill(workerPid, 'SIGKILL')).toBe(true);
      expect(await control.done).toEqual({ status: 'reservation_retained' });
      workerExited = true;
      expect(recoverOrphanedRuns(db, new LaunchRegistry())).toBe(0);
      expect(
        db.prepare('SELECT generation, state FROM strict_v2_attempts ORDER BY generation').all(),
      ).toEqual([
        { generation: 1, state: 'drained' },
        { generation: 2, state: 'orphaned' },
      ]);
      expect(admitStrictV2ConfiguredPrespawn(db, approval, scope)).toEqual({
        replayed: true,
        receipt: admission.receipt,
      });
      expect(
        admitStrictV2ConfiguredPrespawn(db, { ...approval, requestId: 'another-request' }, scope),
      ).toMatchObject({ replayed: false, receipt: { decision: 'rejected' } });
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(2);
      expect(db.prepare('SELECT count(*) FROM strict_v2_resume_decisions').pluck().get()).toBe(2);
      expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(1);
      expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(1);
      expect(db.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get()).toBe(0);
      expect(sumRunningCaps(db)).toBe(2);
      expect(previewResume(db, 'root').eligible).toBe(false);
      expect(() => refuseResume()).toThrow(/resume is unavailable/i);

      db.prepare(
        'INSERT INTO dossier (id, case_id, facts, issues, timeline, finalized) VALUES (?, ?, ?, ?, ?, 1)',
      ).run('d', 'case', '', '', '');
      db.prepare(
        `INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs,
        axes_json, profile_json, cost_estimate_usd, cost_cap_usd, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
      ).run(
        'contender',
        'case',
        procedure.id,
        String(procedure.version),
        1,
        '[]',
        JSON.stringify(input.snapshot.run.root.profile),
        1,
        1,
      );
      vi.restoreAllMocks();
      const spawn = exitWorker.spawnStrictV2HandshakenExitWorker;
      vi.spyOn(exitWorker, 'spawnStrictV2HandshakenExitWorker').mockImplementation(
        (identity, command, _args, options, timeout, startup, gated, graceful) =>
          spawn(
            identity,
            command,
            [viteNode, launchChildPath],
            options,
            timeout,
            startup,
            gated,
            graceful,
          ),
      );
      setAppState(db, 'config.default_provider', 'mock');
      await expect(
        startLaunch(db, 'contender', { registry: new LaunchRegistry() }),
      ).rejects.toMatchObject({ code: 'budget_exceeded' });
      expect(db.prepare("SELECT status FROM runs WHERE id = 'contender'").pluck().get()).toBe(
        'pending',
      );
      expect(sumRunningCaps(db)).toBe(2);
      expect(requests).toHaveLength(1);
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db.pragma('foreign_key_check')).toEqual([]);
      expect(readStrictV2DeadOwnerUncertainty(db, 'root')).toEqual([
        {
          childId: 'child',
          turnOrdinal: 2,
          actorIndex: 0,
          callId: expect.any(String),
          source: 'dispatch',
        },
      ]);
    } finally {
      if (workerPid && !workerExited) {
        try {
          process.kill(workerPid, 'SIGKILL');
        } catch {
          // The worker has already exited.
        }
      }
      if (done) await done.catch(() => undefined);
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      db.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(directory, { recursive: true, force: true });
    }
  }, 45000);
});
