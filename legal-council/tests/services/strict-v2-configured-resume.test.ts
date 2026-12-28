import { mkdtempSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { appendStrictV2SettlementInterruption } from '../../src/db/strict-v2-settlement-interruption.js';
import { publishStrictV2Drain } from '../../src/db/strict-v2-drain.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { decideStrictV2Admission } from '../../src/db/strict-v2-admission.js';
import { calculateCallCost } from '../../src/engine/providers/cost.js';
import { osKeychainStore, setKeyStore } from '../../src/engine/providers/keychain.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { freezeStrictV2ProxyPricing } from '../../src/engine/strict-v2-pricing.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { runStrictWorker } from '../../src/engine/strict-worker.js';
import { computeResumePreview } from '../../src/services/resume-service.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { findProcedure } from '../../src/services/run-setup.js';
import { runOutputTokens } from '../../src/services/run-providers.js';
import { deriveStrictProviderCredentialScope } from '../../src/services/strict-provider-credential-scope.js';
import {
  admitStrictV2ConfiguredPrespawn,
  admitStrictV2ConfiguredResume,
} from '../../src/services/strict-v2-configured-resume-admission.js';
import { createStrictV2WorkerStore } from '../../src/services/strict-v2-experimental.js';
import { prepareStrictV2ResumePreview } from '../../src/services/strict-v2-resume-preview.js';
import { prepareStrictV2ReadyPreview } from '../../src/services/strict-v2-ready-preview.js';
import { storeProviderKey } from '../../src/services/credentials.js';
import { startExperimentalConfiguredResume } from '../../src/services/strict-v2-configured-resume-supervisor.js';
import { superviseStrictV2PrespawnConfigured } from '../../src/services/strict-v2-prespawn-supervisor.js';
import { bridgeStrictV2ConfiguredPrespawn } from '../../src/services/strict-v2-prespawn-bridge.js';
import { startExperimentalMockResume } from '../../src/services/strict-v2-resume-integration.js';
import * as exitWorker from '../../src/services/strict-v2-exit.js';
import * as startupProtocol from '../../src/services/strict-v2-startup-protocol.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';
import {
  observeStrictV2DeadOwner,
  recoverStrictV2DeadOwner,
} from '../../src/db/strict-v2-dead-owner-recovery.js';
import { readStrictV2DeadOwnerUncertainty } from '../../src/db/strict-v2-dead-owner-uncertainty.js';

const key = 'configured-resume-test-key';
const model = 'proxy-alias';
const firstOwner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
const owner = {
  generation: 2,
  processIdentity: 'resume-process',
  handshakeNonceId: 'resume-nonce',
};
const bound = { tokensPerByte: 1, framingTokens: 100 };
const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const childPath = fileURLToPath(
  new URL('../../src/services/strict-v2-configured-resume-process.ts', import.meta.url),
);
const parentDeathPath = fileURLToPath(
  new URL('../integration/strict-v2-configured-parent-death-worker.ts', import.meta.url),
);

afterEach(() => {
  setKeyStore(osKeychainStore);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function fixture(path: string, baseUrl: string, firstCall = false) {
  const result = strictV2InitialFixture(path);
  const { db, input } = result;
  const today = new Date().toISOString().slice(0, 10);
  const scope = deriveStrictProviderCredentialScope({ provider: 'litellm', baseUrl, apiKey: key });
  const policy = freezeStrictV2ProxyPricing({
    provider: 'litellm',
    model,
    validFrom: today,
    validThrough: today,
    maxInputTokens: 10000,
    maxOutputTokens: runOutputTokens(model),
    cacheMode: 'included-in-input-no-storage',
  });
  if (!policy.ok) throw new Error(policy.reason);
  const inputCost = calculateCallCost({
    modelId: model,
    pricingDate: today,
    usage: { inputTokens: policy.value.maxInputTokens, outputTokens: 0, source: 'estimate' },
  }).inputCost;
  const outputCost = calculateCallCost({
    modelId: model,
    pricingDate: today,
    usage: { inputTokens: policy.value.maxInputTokens, outputTokens: 1000000, source: 'estimate' },
  }).outputCost;
  const pricing = {
    version: 'token-v1' as const,
    inputUsdPerMillion: (inputCost * 1000000) / policy.value.maxInputTokens,
    outputUsdPerMillion: outputCost,
    policy: { ...policy.value },
  };
  input.snapshot.pricing = pricing;
  input.snapshot.run.pricing = pricing;
  input.snapshot.run.root.started_at = `${today}T00:00:00Z`;
  input.snapshot.run.children[0].started_at = `${today}T00:00:00Z`;
  const procedure = structuredClone(findProcedure('civil_ordinary'));
  input.snapshot.run.root.procedure_id = procedure.id;
  input.snapshot.run.root.procedure_version = procedure.version;
  input.snapshot.run.children[0].procedure_id = procedure.id;
  input.snapshot.run.children[0].procedure_version = procedure.version;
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
  setAppState(db, 'config.default_provider', 'litellm');
  setAppState(db, 'config.default_model', model);
  setAppState(db, 'config.litellm_base_url', baseUrl);
  setAppState(db, 'config.global_budget_usd', '50');
  vi.stubEnv('LITELLM_API_KEY', key);
  vi.stubEnv('LC_CONFIG_DEFAULT_PROVIDER', undefined);
  vi.stubEnv('LC_CONFIG_DEFAULT_MODEL', undefined);
  vi.stubEnv('LC_CONFIG_LITELLM_BASE_URL', undefined);
  vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', undefined);
  strictV2Write(db, () => createStrictV2InitialHistory(db, input));
  const binding = {
    engineRevision: 'strict-worker-v1' as const,
    pricingVersion: 'token-v1' as const,
    credentialScope: scope,
  };
  if (firstCall) {
    const store = createStrictV2WorkerStore(
      {
        db,
        generation: 1,
        processIdentity: firstOwner.processIdentity,
        handshakeNonceId: firstOwner.handshakeId,
      },
      binding,
      firstOwner,
    );
    const result = await runStrictWorker({
      owner: firstOwner,
      lease: { rootId: 'root', epoch: 1 },
      ...store,
      boundedDispatch: bound,
      trusted: {
        validate: () => true,
        bind: () => {
          const body = '{}';
          return {
            prepare: () =>
              Object.freeze({
                body,
                bodySha256: createHash('sha256').update(body).digest('hex'),
                requestBytes: Buffer.byteLength(body),
                costUpperBoundUsd: null,
                proxyCostEstimateUsd: 0.001,
              }),
            callPrepared: async () => ({
              content: 'first',
              isAiGenerated: true,
              tokens: { input: 1, output: 0, total: 1, source: 'provider' },
              costUsd: pricing.inputUsdPerMillion / 1000000,
              costComplete: true,
            }),
            drain: async () => {},
          };
        },
      },
      interruptAfterCheckpoint: (checkpoint) => checkpoint.machine.turnsTaken === 1,
    });
    expect(result.status).toBe('interrupted');
  }
  publishStrictV2Drain(db, {
    rootId: 'root',
    generation: 1,
    workerPid: process.pid,
    processIdentity: firstOwner.processIdentity,
    handshakeNonceId: firstOwner.handshakeId,
    transportDrained: true,
  });
  const preview = prepareStrictV2ResumePreview(db, 'root', binding);
  const approval = {
    version: 2 as const,
    rootId: 'root',
    requestId: 'resume',
    previewToken: preview.previewToken,
    approvedCapUsd: 2,
    confirmCost: true as const,
    acknowledgeUncertainCharges: true as const,
  };
  return { ...result, binding, scope, approval };
}

function useSourceChild() {
  const spawn = exitWorker.spawnStrictV2HandshakenExitWorker;
  vi.spyOn(exitWorker, 'spawnStrictV2HandshakenExitWorker').mockImplementation(
    (binding, command, _args, options, timeout, startup, gated, graceful) =>
      spawn(binding, command, [viteNode, childPath], options, timeout, startup, gated, graceful),
  );
}

async function withTimeout<T>(promise: Promise<T>, milliseconds: number, message: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe('experimental configured resume', () => {
  it('aborts a blocked local request after the admitting parent dies', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'configured-parent-death-'));
    let observeRequest!: () => void;
    let observeClose!: () => void;
    const requestObserved = new Promise<void>((resolve) => (observeRequest = resolve));
    const socketClosed = new Promise<void>((resolve) => (observeClose = resolve));
    let calls = 0;
    const server = http.createServer((request, response) => {
      response.on('close', observeClose);
      request.resume();
      request.on('end', () => {
        calls++;
        observeRequest();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing address');
    const path = join(directory, 'run.db');
    const { db, scope } = await fixture(path, `http://127.0.0.1:${address.port}/v1`);
    let parent: ReturnType<typeof spawn> | undefined;
    let parentExit: Promise<unknown> | undefined;
    try {
      strictV2Write(db, () => {
        appendStrictV2SettlementInterruption(
          db,
          {
            rootId: 'root',
            generation: 1,
            workerPid: firstOwner.pid,
            processIdentity: firstOwner.processIdentity,
            handshakeNonceId: firstOwner.handshakeId,
          },
          new Date().toISOString(),
        );
        db.prepare("UPDATE runs SET status = 'errored' WHERE id = 'root'").run();
      });
      parent = spawn(process.execPath, [viteNode, parentDeathPath, path, scope], {
        env: process.env,
        stdio: 'ignore',
      });
      parentExit = new Promise((resolve) => parent!.once('close', resolve));
      await withTimeout(
        Promise.race([
          requestObserved,
          parentExit.then(() => {
            throw new Error('Parent exited before dispatch');
          }),
        ]),
        10000,
        'Dispatch timed out',
      );
      const observed = observeStrictV2DeadOwner(db, 'root');
      expect(observed).toMatchObject({ generation: 2 });
      expect(recoverStrictV2DeadOwner(db, observed!)).toBe(false);
      expect(parent.kill('SIGKILL')).toBe(true);
      await parentExit;
      await withTimeout(socketClosed, 5000, 'Socket remained open');
      const deadline = Date.now() + 5000;
      let recovered = false;
      while (!recovered && Date.now() < deadline) {
        const current = observeStrictV2DeadOwner(db, 'root');
        recovered = current !== null && recoverStrictV2DeadOwner(db, current);
        if (recovered) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(recovered).toBe(true);
      expect(
        db.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
      ).toBe('orphaned');
      expect(readStrictV2DeadOwnerUncertainty(db, 'root')).toHaveLength(1);
      expect(sumRunningCaps(db)).toBe(2);
      expect(calls).toBe(1);
      expect(db.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get()).toBe(0);
    } finally {
      if (parent && parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL');
      if (parentExit) await parentExit;
      db.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30000);

  it('revokes an unstarted admission when the credential changes before startup', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'configured-prespawn-unstarted-'));
    const { db, approval, scope, binding } = await fixture(
      join(directory, 'run.db'),
      'http://127.0.0.1:12345/v1',
    );
    const registry = new LaunchRegistry();
    try {
      strictV2Write(db, () => {
        appendStrictV2SettlementInterruption(
          db,
          {
            rootId: 'root',
            generation: 1,
            workerPid: firstOwner.pid,
            processIdentity: firstOwner.processIdentity,
            handshakeNonceId: firstOwner.handshakeId,
          },
          new Date().toISOString(),
        );
        db.prepare("UPDATE runs SET status = 'errored' WHERE id = 'root'").run();
      });
      const terms = {
        ...approval,
        previewToken: prepareStrictV2ResumePreview(db, 'root', binding).previewToken,
      };
      const first = bridgeStrictV2ConfiguredPrespawn(db, registry, terms, scope, bound);
      expect(first.receipt).toMatchObject({ decision: 'accepted', generation: 2 });
      const active = registry.get('root');
      expect(active).toBeDefined();
      vi.stubEnv('LITELLM_API_KEY', 'changed-before-start');
      await active!.done;
      expect(registry.has('root')).toBe(false);
      expect(sumRunningCaps(db)).toBe(2);
      expect(
        db.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
      ).toBe('abandoned');
      expect(
        db.prepare('SELECT count(*) FROM strict_v2_spawn_capability_bindings').pluck().get(),
      ).toBe(0);
      expect(bridgeStrictV2ConfiguredPrespawn(db, registry, terms, scope, bound)).toEqual({
        replayed: true,
        receipt: first.receipt,
      });
      vi.stubEnv('LITELLM_API_KEY', key);
      const preview = prepareStrictV2ResumePreview(db, 'root', binding);
      expect(preview.cleanBoundary).toBe(true);
      const second = bridgeStrictV2ConfiguredPrespawn(
        db,
        registry,
        { ...terms, requestId: 'after-unstarted', previewToken: preview.previewToken },
        scope,
        bound,
      );
      expect(second.receipt).toMatchObject({ decision: 'accepted', generation: 3 });
      registry.stop('root');
      await registry.get('root')!.done;
      expect(sumRunningCaps(db)).toBe(2);
      expect(
        db.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 3').pluck().get(),
      ).toBe('abandoned');
    } finally {
      await registry.stopAll();
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('prepares a credential-aware preview without exposing credentials or enabling resume', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'configured-ready-preview-'));
    const { db, binding } = await fixture(join(directory, 'run.db'), 'http://127.0.0.1:12345/v1');
    try {
      strictV2Write(db, () => {
        appendStrictV2SettlementInterruption(
          db,
          {
            rootId: 'root',
            generation: 1,
            workerPid: firstOwner.pid,
            processIdentity: firstOwner.processIdentity,
            handshakeNonceId: firstOwner.handshakeId,
          },
          new Date().toISOString(),
        );
        db.prepare("UPDATE runs SET status = 'errored' WHERE id = 'root'").run();
      });
      const before = db.prepare('SELECT total_changes()').pluck().get();
      const preview = await prepareStrictV2ReadyPreview(db, 'root');
      expect(preview).toMatchObject({
        eligible: false,
        admissionAllowed: false,
        cleanBoundary: true,
        compatible: true,
        previewToken: prepareStrictV2ResumePreview(db, 'root', binding).previewToken,
      });
      expect(JSON.stringify(preview)).not.toContain(key);
      expect(JSON.stringify(preview)).not.toContain(binding.credentialScope);
      expect(db.prepare('SELECT total_changes()').pluck().get()).toBe(before);
      vi.stubEnv('LITELLM_API_KEY', 'different');
      expect(await prepareStrictV2ReadyPreview(db, 'root')).toMatchObject({
        cleanBoundary: false,
        compatible: false,
      });
      vi.stubEnv('LITELLM_API_KEY', key);
      setAppState(db, 'config.default_model', 'different');
      expect(await prepareStrictV2ReadyPreview(db, 'root')).toMatchObject({
        cleanBoundary: true,
        compatible: false,
      });
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('primes the keychain and rejects a destination changed during priming', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'configured-preview-keychain-'));
    const { db } = await fixture(join(directory, 'run.db'), 'http://127.0.0.1:12345/v1');
    let changeDestination = false;
    setKeyStore({
      get: async () => {
        if (changeDestination) setAppState(db, 'config.litellm_base_url', 'http://localhost:8000');
        return key;
      },
      set: async () => {},
      delete: async () => {},
    });
    try {
      await storeProviderKey(db, 'litellm', key);
      vi.stubEnv('LITELLM_API_KEY', undefined);
      await prepareStrictV2ReadyPreview(db, 'root');
      expect(process.env.LITELLM_API_KEY).toBe(key);
      vi.stubEnv('LITELLM_API_KEY', undefined);
      changeDestination = true;
      await expect(prepareStrictV2ReadyPreview(db, 'root')).rejects.toThrow(
        'provider changed during preparation',
      );
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(['drain', 'timeout'])(
    'handles a graceful stop during an in-flight configured call: %s',
    async (scenario) => {
      const directory = mkdtempSync(join(tmpdir(), 'configured-prespawn-stop-'));
      let pendingResponse: http.ServerResponse | undefined;
      let observeRequest!: () => void;
      const requestObserved = new Promise<void>((resolve) => {
        observeRequest = resolve;
      });
      let calls = 0;
      const server = http.createServer((request, response) => {
        request.resume();
        request.on('end', () => {
          calls += 1;
          pendingResponse = response;
          observeRequest();
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing address');
      const { db, approval, scope, binding } = await fixture(
        join(directory, 'run.db'),
        `http://127.0.0.1:${address.port}/v1`,
      );
      let control: ReturnType<typeof superviseStrictV2PrespawnConfigured> | undefined;
      try {
        strictV2Write(db, () => {
          appendStrictV2SettlementInterruption(
            db,
            {
              rootId: 'root',
              generation: 1,
              workerPid: firstOwner.pid,
              processIdentity: firstOwner.processIdentity,
              handshakeNonceId: firstOwner.handshakeId,
            },
            new Date().toISOString(),
          );
          db.prepare("UPDATE runs SET status = 'errored' WHERE id = 'root'").run();
        });
        const terms = {
          ...approval,
          previewToken: prepareStrictV2ResumePreview(db, 'root', binding).previewToken,
        };
        const admission = admitStrictV2ConfiguredPrespawn(db, terms, scope);
        if (admission.replayed || !admission.capability) throw new Error('Admission failed');
        control = superviseStrictV2PrespawnConfigured(
          db,
          { rootId: 'root', generation: 2 },
          admission.capability,
          scope,
          bound,
          // One limit covers startup and the graceful stop; startup alone can take seconds under load.
          10_000,
        );
        await control.ready;
        await requestObserved;
        control.stop();
        control.stop();
        if (scenario === 'drain') {
          await new Promise((resolve) => setTimeout(resolve, 100));
          expect(sumRunningCaps(db)).toBe(2);
          pendingResponse!.writeHead(200, {
            'content-type': 'application/json',
            'x-litellm-response-cost': '0.0001',
          });
          pendingResponse!.end(
            JSON.stringify({
              model,
              choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'next' } }],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            }),
          );
          expect(await control.done).toMatchObject({ status: 'settled', workerStatus: 'stopped' });
          expect(sumRunningCaps(db)).toBe(0);
          expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(1);
          expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(1);
        } else {
          expect(await control.done).toEqual({ status: 'reservation_retained' });
          expect(sumRunningCaps(db)).toBe(2);
          expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(0);
        }
        expect(calls).toBe(1);
        expect(
          db
            .prepare("SELECT count(*) FROM strict_v2_call_receipts WHERE phase = 'dispatch'")
            .pluck()
            .get(),
        ).toBe(1);
      } finally {
        control?.stop();
        if (control) await control.done;
        db.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(directory, { recursive: true, force: true });
      }
    },
    30000,
  );

  it('executes an admitted pre-spawn continuation through a fixed child over localhost', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'configured-prespawn-child-'));
    const requests: string[] = [];
    const authorizations: (string | undefined)[] = [];
    const server = http.createServer((request, response) => {
      authorizations.push(request.headers.authorization);
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => {
        body += chunk;
      });
      request.on('end', () => {
        requests.push(body);
        response.writeHead(200, {
          'content-type': 'application/json',
          'x-litellm-response-cost': '0.0001',
        });
        response.end(
          JSON.stringify({
            model,
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'next' } }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing address');
    const { db, approval, scope, binding } = await fixture(
      join(directory, 'run.db'),
      `http://127.0.0.1:${address.port}/v1`,
      true,
    );
    let control: ReturnType<typeof superviseStrictV2PrespawnConfigured> | undefined;
    try {
      strictV2Write(db, () => {
        appendStrictV2SettlementInterruption(
          db,
          {
            rootId: 'root',
            generation: 1,
            workerPid: firstOwner.pid,
            processIdentity: firstOwner.processIdentity,
            handshakeNonceId: firstOwner.handshakeId,
          },
          new Date().toISOString(),
        );
        db.prepare("UPDATE runs SET status = 'errored' WHERE id = 'root'").run();
      });
      const terms = {
        ...approval,
        previewToken: prepareStrictV2ResumePreview(db, 'root', binding).previewToken,
      };
      const firstCosts = db
        .prepare('SELECT id, run_id, cost_usd FROM cost_events ORDER BY rowid')
        .all() as { id: string; run_id: string; cost_usd: number }[];
      const firstTranscripts = db.prepare('SELECT * FROM transcripts ORDER BY rowid').all();
      const firstDispatches = db
        .prepare(
          "SELECT call_id, child_id, turn_ordinal, actor_index FROM strict_v2_call_receipts WHERE generation = 1 AND phase = 'dispatch' ORDER BY rowid",
        )
        .all();
      expect(firstCosts).toHaveLength(1);
      expect(firstCosts[0].cost_usd).toBeGreaterThan(0);
      expect(firstTranscripts).toHaveLength(1);
      expect(firstDispatches).toHaveLength(1);
      expect(prepareStrictV2ResumePreview(db, 'root', binding).recordedSpendUsd).toBe(
        firstCosts[0].cost_usd,
      );
      const admission = admitStrictV2ConfiguredPrespawn(db, terms, scope);
      if (admission.replayed || !admission.capability) throw new Error('Admission failed');
      expect(sumRunningCaps(db)).toBe(2);
      control = superviseStrictV2PrespawnConfigured(
        db,
        { rootId: 'root', generation: 2 },
        admission.capability,
        scope,
        bound,
      );
      vi.stubEnv('LITELLM_API_KEY', 'changed-after-spawn');
      await control.ready;
      const outcome = await control.done;
      expect(outcome).toEqual({
        status: 'settled',
        workerStatus: 'completed',
        spendUsd: expect.any(Number),
      });
      expect(requests.length).toBeGreaterThan(0);
      expect(authorizations).toEqual(requests.map(() => `Bearer ${key}`));
      const allCosts = db
        .prepare('SELECT id, run_id, cost_usd FROM cost_events ORDER BY rowid')
        .all() as { id: string; run_id: string; cost_usd: number }[];
      const allTranscripts = db.prepare('SELECT * FROM transcripts ORDER BY rowid').all();
      const resumedDispatches = db
        .prepare(
          "SELECT call_id, child_id, turn_ordinal, actor_index FROM strict_v2_call_receipts WHERE generation = 2 AND phase = 'dispatch' ORDER BY rowid",
        )
        .all();
      expect(allCosts.slice(0, firstCosts.length)).toEqual(firstCosts);
      expect(allTranscripts.slice(0, firstTranscripts.length)).toEqual(firstTranscripts);
      const resumedCosts = allCosts.slice(firstCosts.length);
      expect(resumedCosts).toHaveLength(requests.length);
      for (const cost of resumedCosts) expect(cost.cost_usd).toBeGreaterThanOrEqual(0.0001);
      expect(resumedDispatches).toHaveLength(requests.length);
      for (const dispatch of firstDispatches)
        expect(resumedDispatches).not.toContainEqual(dispatch);
      if (outcome.status !== 'settled') throw new Error('Resume did not settle');
      expect(outcome.spendUsd).toBeCloseTo(
        firstCosts[0].cost_usd + resumedCosts.reduce((sum, cost) => sum + cost.cost_usd, 0),
        12,
      );
      expect(
        db
          .prepare("SELECT count(*) FROM strict_v2_call_receipts WHERE phase = 'dispatch'")
          .pluck()
          .get(),
      ).toBe(requests.length + 1);
      expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(
        requests.length + 1,
      );
      expect(sumRunningCaps(db)).toBe(0);
      expect(admitStrictV2ConfiguredPrespawn(db, terms, scope)).toEqual({
        replayed: true,
        receipt: admission.receipt,
      });
    } finally {
      control?.stop();
      if (control) await control.done;
      db.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30000);

  it.each(['invalid-capability', 'stop', 'credential-changed', 'settlement-failed'])(
    'retains the pre-spawn reservation on %s',
    async (scenario) => {
      const directory = mkdtempSync(join(tmpdir(), 'configured-prespawn-failure-'));
      let calls = 0;
      const server = http.createServer((request, response) => {
        request.resume();
        request.on('end', () => {
          calls += 1;
          response.writeHead(200, {
            'content-type': 'application/json',
            'x-litellm-response-cost': '0.0001',
          });
          response.end(
            JSON.stringify({
              model,
              choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'next' } }],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            }),
          );
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing address');
      const { db, approval, scope, binding } = await fixture(
        join(directory, 'run.db'),
        `http://127.0.0.1:${address.port}/v1`,
      );
      let control: ReturnType<typeof superviseStrictV2PrespawnConfigured> | undefined;
      try {
        strictV2Write(db, () => {
          appendStrictV2SettlementInterruption(
            db,
            {
              rootId: 'root',
              generation: 1,
              workerPid: firstOwner.pid,
              processIdentity: firstOwner.processIdentity,
              handshakeNonceId: firstOwner.handshakeId,
            },
            new Date().toISOString(),
          );
          db.prepare("UPDATE runs SET status = 'errored' WHERE id = 'root'").run();
        });
        const terms = {
          ...approval,
          previewToken: prepareStrictV2ResumePreview(db, 'root', binding).previewToken,
        };
        const admission = admitStrictV2ConfiguredPrespawn(db, terms, scope);
        if (admission.replayed || !admission.capability) throw new Error('Admission failed');
        if (scenario === 'credential-changed') {
          vi.stubEnv('LITELLM_API_KEY', 'different');
          expect(() =>
            superviseStrictV2PrespawnConfigured(
              db,
              { rootId: 'root', generation: 2 },
              admission.capability!,
              scope,
              bound,
            ),
          ).toThrow('credential changed');
        } else {
          if (scenario === 'settlement-failed')
            db.exec(`CREATE TRIGGER reject_prespawn_settlement BEFORE UPDATE OF status ON runs
              WHEN NEW.id = 'root' AND NEW.status != 'running'
              BEGIN SELECT RAISE(ABORT, 'settlement rejected'); END`);
          control = superviseStrictV2PrespawnConfigured(
            db,
            { rootId: 'root', generation: 2 },
            scenario === 'invalid-capability' ? 'a'.repeat(64) : admission.capability,
            scope,
            bound,
          );
          if (scenario === 'stop') control.stop();
          expect(await control.done).toEqual({ status: 'reservation_retained' });
        }
        expect(sumRunningCaps(db)).toBe(2);
        expect(db.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get()).toBe(
          0,
        );
        if (scenario !== 'settlement-failed') expect(calls).toBe(0);
        expect(admitStrictV2ConfiguredPrespawn(db, terms, scope)).toEqual({
          replayed: true,
          receipt: admission.receipt,
        });
      } finally {
        control?.stop();
        if (control) await control.done;
        db.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(directory, { recursive: true, force: true });
      }
    },
    30000,
  );

  it('checks credentials and settings before reserving a pre-spawn capability', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'configured-prespawn-admission-'));
    const { db, approval, scope } = await fixture(
      join(directory, 'run.db'),
      'http://127.0.0.1:12345/v1',
    );
    try {
      strictV2Write(db, () => {
        appendStrictV2SettlementInterruption(
          db,
          {
            rootId: 'root',
            generation: 1,
            workerPid: firstOwner.pid,
            processIdentity: firstOwner.processIdentity,
            handshakeNonceId: firstOwner.handshakeId,
          },
          new Date().toISOString(),
        );
        db.prepare("UPDATE runs SET status = 'errored' WHERE id = 'root'").run();
      });
      const compatible = {
        engineRevision: 'strict-worker-v1' as const,
        pricingVersion: 'token-v1' as const,
        credentialScope: scope,
      };
      const terms = {
        ...approval,
        previewToken: prepareStrictV2ResumePreview(db, 'root', compatible).previewToken,
      };
      vi.stubEnv('LITELLM_API_KEY', 'different');
      expect(() => admitStrictV2ConfiguredPrespawn(db, terms, scope)).toThrow();
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(1);
      vi.stubEnv('LITELLM_API_KEY', key);
      const freshApproval = { ...terms, requestId: 'prespawn' };
      const result = admitStrictV2ConfiguredPrespawn(db, freshApproval, scope);
      expect(result).toMatchObject({
        replayed: false,
        receipt: { decision: 'accepted', generation: 2 },
        capability: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      expect(sumRunningCaps(db)).toBe(2);
      expect(
        db
          .prepare(
            "SELECT state, worker_pid FROM strict_v2_attempts WHERE root_id = 'root' AND generation = 2",
          )
          .get(),
      ).toEqual({ state: 'unbound', worker_pid: null });
      expect(admitStrictV2ConfiguredPrespawn(db, freshApproval, scope)).toEqual({
        replayed: true,
        receipt: result.receipt,
      });
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('binds admission to credentials, settings, generation and ownership before committing', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'configured-resume-admission-'));
    const current = await fixture(join(directory, 'run.db'), 'http://127.0.0.1:12345/v1');
    const { db, approval, scope } = current;
    try {
      const assertHeld = vi.fn();
      vi.stubEnv('LITELLM_API_KEY', 'different');
      expect(() => admitStrictV2ConfiguredResume(db, approval, owner, scope, assertHeld)).toThrow();
      vi.stubEnv('LITELLM_API_KEY', key);
      expect(() =>
        admitStrictV2ConfiguredResume(db, approval, { ...owner, generation: 3 }, scope, assertHeld),
      ).toThrow();
      setAppState(db, 'config.default_model', 'changed');
      expect(() => admitStrictV2ConfiguredResume(db, approval, owner, scope, assertHeld)).toThrow();
      setAppState(db, 'config.default_model', model);
      expect(() =>
        admitStrictV2ConfiguredResume(db, approval, owner, scope, () => {
          throw new Error('lost');
        }),
      ).toThrow('lost');
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(1);
      const admitted = admitStrictV2ConfiguredResume(db, approval, owner, scope, assertHeld);
      expect(admitted).toMatchObject({
        replayed: false,
        receipt: { decision: 'accepted', generation: 2 },
      });
      expect(admitStrictV2ConfiguredResume(db, approval, owner, scope, assertHeld)).toMatchObject({
        replayed: true,
      });
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(2);
      expect(sumRunningCaps(db)).toBe(2);
      expect(computeResumePreview(db, 'root').eligible).toBe(false);
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('fails closed on expired pricing windows', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'configured-resume-pricing-'));
    const current = await fixture(join(directory, 'run.db'), 'http://127.0.0.1:12345/v1');
    const { db, approval, scope } = current;
    try {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(Date.now() + 86400000));
      expect(() => admitStrictV2ConfiguredResume(db, approval, owner, scope, () => {})).toThrow();
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(1);
    } finally {
      vi.useRealTimers();
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('retains unknown startup across registries without blocking other databases', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'configured-resume-unknown-'));
    const current = await fixture(join(directory, 'run.db'), 'http://127.0.0.1:12345/v1');
    const { db, approval, scope } = current;
    try {
      const request = {
        requestId: approval.requestId,
        previewToken: approval.previewToken,
        approvedCapUsd: approval.approvedCapUsd,
        confirmCost: approval.confirmCost,
        acknowledgeUncertainCharges: approval.acknowledgeUncertainCharges,
      };
      vi.spyOn(exitWorker, 'spawnStrictV2HandshakenExitWorker').mockImplementation(() => {
        throw new Error('startup unavailable');
      });
      const registry = new LaunchRegistry();
      const result = await startExperimentalConfiguredResume(
        db,
        'root',
        request,
        registry,
        scope,
        bound,
      );
      expect(result.status).toBe('outcome_unknown');
      if (result.status !== 'outcome_unknown') throw new Error('Expected unknown startup');
      expect(await result.done).toEqual({
        status: 'reservation_retained',
        reason: 'startup_failed',
      });
      await expect(
        startExperimentalMockResume(
          db,
          'root',
          { ...request, requestId: 'mock-after-configured' },
          new LaunchRegistry(),
        ),
      ).rejects.toThrow(/outcome is unknown/);
      decideStrictV2Admission(db, { ...approval, requestId: 'other' });
      await expect(
        startExperimentalConfiguredResume(
          db,
          'root',
          { ...request, requestId: 'other' },
          registry,
          scope,
          bound,
        ),
      ).rejects.toThrow(/outcome is unknown/);
      await expect(
        startExperimentalConfiguredResume(
          db,
          'root',
          { ...request, approvedCapUsd: 3 },
          registry,
          scope,
          bound,
        ),
      ).rejects.toThrow(/outcome is unknown/);
      await expect(
        startExperimentalConfiguredResume(
          db,
          'root',
          { ...request, requestId: 'different-registry' },
          new LaunchRegistry(),
          scope,
          bound,
        ),
      ).rejects.toThrow(/outcome is unknown/);
      const other = await fixture(join(directory, 'other.db'), 'http://127.0.0.1:12345/v1');
      try {
        const otherResult = await startExperimentalConfiguredResume(
          other.db,
          'root',
          {
            ...request,
            requestId: 'different-database',
            previewToken: other.approval.previewToken,
          },
          new LaunchRegistry(),
          other.scope,
          bound,
        );
        expect(otherResult.status).toBe('outcome_unknown');
        if (otherResult.status === 'outcome_unknown') await otherResult.done;
      } finally {
        other.db.close();
      }
      decideStrictV2Admission(db, approval);
      expect(
        await startExperimentalConfiguredResume(db, 'root', request, registry, scope, bound),
      ).toMatchObject({ status: 'existing_unverified' });
      await expect(
        startExperimentalConfiguredResume(
          db,
          'root',
          { ...request, requestId: 'other' },
          registry,
          scope,
          bound,
        ),
      ).rejects.toThrow(/outcome is unknown/);
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(1);
      expect(sumRunningCaps(db)).toBe(2);
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('resumes through the real child over localhost without dispatching a committed turn twice', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'configured-resume-child-'));
    const requests: string[] = [];
    const server = http.createServer((request, response) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => {
        body += chunk;
      });
      request.on('end', () => {
        requests.push(body);
        response.writeHead(200, {
          'content-type': 'application/json',
          'x-litellm-response-cost': '0.0001',
        });
        response.end(
          JSON.stringify({
            model,
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'next' } }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing address');
    const current = await fixture(
      join(directory, 'run.db'),
      `http://127.0.0.1:${address.port}/v1`,
      true,
    );
    const { db, approval, scope } = current;
    try {
      const request = {
        requestId: approval.requestId,
        previewToken: approval.previewToken,
        approvedCapUsd: approval.approvedCapUsd,
        confirmCost: approval.confirmCost,
        acknowledgeUncertainCharges: approval.acknowledgeUncertainCharges,
      };
      useSourceChild();
      const registry = new LaunchRegistry();
      const result = await startExperimentalConfiguredResume(
        db,
        'root',
        request,
        registry,
        scope,
        bound,
      );
      expect(result.status).toBe('started');
      if (result.status !== 'started') throw new Error('Resume did not start');
      expect(result.generation).toBe(2);
      expect(await result.done).toEqual({
        status: 'settled',
        workerStatus: 'completed',
        spendUsd: expect.any(Number),
      });
      expect(requests.length).toBeGreaterThan(0);
      expect(
        db
          .prepare("SELECT count(*) FROM strict_v2_call_receipts WHERE phase = 'dispatch'")
          .pluck()
          .get(),
      ).toBe(requests.length + 1);
      expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(
        requests.length + 1,
      );
      expect(
        db.prepare('SELECT generation, state FROM strict_v2_attempts ORDER BY generation').all(),
      ).toEqual([
        { generation: 1, state: 'drained' },
        { generation: 2, state: 'drained' },
      ]);
      expect(sumRunningCaps(db)).toBe(0);
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe(
        'completed',
      );
      expect(
        await startExperimentalConfiguredResume(db, 'root', request, registry, scope, bound),
      ).toMatchObject({ status: 'existing_unverified' });
      expect(db.prepare('SELECT count(*) FROM strict_v2_attempts').pluck().get()).toBe(2);
    } finally {
      db.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30000);

  it.each(['unknown acknowledgement', 'failed exit', 'failed drain', 'failed settlement'])(
    'retains the reservation on %s after a real resume',
    async (scenario) => {
      const directory = mkdtempSync(join(tmpdir(), 'configured-resume-retained-'));
      let releaseResponse!: () => void;
      let requestReceived!: () => void;
      const received = new Promise<void>((resolve) => {
        requestReceived = resolve;
      });
      const server = http.createServer((request, response) => {
        request.resume();
        request.on('end', () => {
          requestReceived();
          releaseResponse = () => {
            response.writeHead(200, {
              'content-type': 'application/json',
              'x-litellm-response-cost': '0.0001',
            });
            response.end(
              JSON.stringify({
                model,
                choices: [
                  { finish_reason: 'stop', message: { role: 'assistant', content: 'next' } },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
              }),
            );
          };
          if (scenario !== 'failed exit') releaseResponse();
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing address');
      const { db, approval, scope } = await fixture(
        join(directory, 'run.db'),
        `http://127.0.0.1:${address.port}/v1`,
      );
      try {
        useSourceChild();
        if (scenario === 'unknown acknowledgement') {
          const acknowledge = startupProtocol.strictV2StartupAcknowledgement;
          vi.spyOn(startupProtocol, 'strictV2StartupAcknowledgement').mockImplementation(
            async (identity) => {
              await acknowledge(identity);
              throw new Error('Acknowledgement lost');
            },
          );
        }
        if (scenario === 'failed drain')
          db.exec(`CREATE TRIGGER reject_resume_drain BEFORE UPDATE OF state ON strict_v2_attempts
            WHEN NEW.generation = 2 AND NEW.state = 'drained'
            BEGIN SELECT RAISE(ABORT, 'drain rejected'); END`);
        if (scenario === 'failed settlement')
          db.exec(`CREATE TRIGGER reject_resume_settlement BEFORE UPDATE OF status ON runs
            WHEN NEW.id = 'root' AND NEW.status != 'running'
            BEGIN SELECT RAISE(ABORT, 'settlement rejected'); END`);
        const result = await startExperimentalConfiguredResume(
          db,
          'root',
          {
            requestId: approval.requestId,
            previewToken: approval.previewToken,
            approvedCapUsd: approval.approvedCapUsd,
            confirmCost: approval.confirmCost,
            acknowledgeUncertainCharges: approval.acknowledgeUncertainCharges,
          },
          new LaunchRegistry(),
          scope,
          bound,
        );
        if (scenario === 'unknown acknowledgement') {
          expect(result.status).toBe('outcome_unknown');
        } else {
          expect(result.status).toBe('started');
        }
        if (result.status === 'existing_unverified') throw new Error('Resume did not start');
        if (scenario === 'failed exit') {
          await received;
          const pid = db
            .prepare('SELECT worker_pid FROM strict_v2_attempts WHERE generation = 2')
            .pluck()
            .get() as number;
          process.kill(pid, 'SIGKILL');
          releaseResponse();
        }
        expect(await result.done).toEqual({
          status: 'reservation_retained',
          reason:
            scenario === 'failed settlement'
              ? 'settlement_unconfirmed'
              : scenario === 'unknown acknowledgement'
                ? 'startup_failed'
                : 'child_failed',
        });
        expect(sumRunningCaps(db)).toBe(2);
        expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe(
          'running',
        );
        expect(db.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get()).toBe(
          0,
        );
        expect(computeResumePreview(db, 'root').eligible).toBe(false);
      } finally {
        db.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(directory, { recursive: true, force: true });
      }
    },
    30000,
  );
});
