import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { canonicalJson } from '../../src/db/strict-v2-canonical.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import {
  appendStrictV2Event,
  createStrictV2InitialHistory,
} from '../../src/db/strict-v2-journal.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { calculateCallCost } from '../../src/engine/providers/cost.js';
import { freezeStrictV2ProxyPricing } from '../../src/engine/strict-v2-pricing.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { findProcedure } from '../../src/services/run-setup.js';
import { runOutputTokens } from '../../src/services/run-providers.js';
import { deriveStrictProviderCredentialScope } from '../../src/services/strict-provider-credential-scope.js';
import { prepareStrictV2ResumePreview } from '../../src/services/strict-v2-resume-preview.js';
import { prepareStrictV2MockResumePreview } from '../../src/services/strict-v2-resume-preview.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const workerPath = fileURLToPath(
  new URL('./strict-v2-production-mixed-budget-worker.ts', import.meta.url),
);

function startWorker(args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [viteNode, workerPath, ...args], { env, stdio: 'pipe' });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    },
  );
  return { child, exit, output: () => ({ stdout, stderr }) };
}

async function waitFor(predicate: () => boolean, workers: ReturnType<typeof startWorker>[]) {
  const deadline = Date.now() + 20000;
  while (!predicate()) {
    if (
      workers.some(({ child }) => child.exitCode !== null || child.signalCode !== null) ||
      Date.now() > deadline
    )
      throw new Error(
        `Barrier failed: ${JSON.stringify(workers.map((worker) => worker.output()))}`,
      );
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function fixture(path: string, configured?: { baseUrl: string; key: string }) {
  const { db, input } = strictV2InitialFixture(path);
  const procedure = structuredClone(findProcedure('civil_ordinary'));
  const root = input.snapshot.run.root;
  root.procedure_id = procedure.id;
  root.procedure_version = procedure.version;
  input.snapshot.run.children[0].procedure_id = procedure.id;
  input.snapshot.run.children[0].procedure_version = procedure.version;
  input.snapshot.run.procedure = procedure;
  Object.assign(input.snapshot.run.provider, {
    provider: 'mock',
    model: 'mock',
    baseUrl: '',
    credentialScope: '',
  });
  input.snapshot.pricing.inputUsdPerMillion = 0;
  input.snapshot.pricing.outputUsdPerMillion = 0;
  input.snapshot.run.pricing = { ...input.snapshot.pricing };
  if (configured) configureSnapshot(input, configured);
  const machine = createMachineState(procedure, root.profile, []);
  machine.status = 'running';
  input.checkpoints[0].machine = save(machine, 0);
  db.prepare(
    "UPDATE runs SET procedure_id = ?, procedure_version = ? WHERE id IN ('root', 'child')",
  ).run(procedure.id, String(procedure.version));
  db.prepare(
    `INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs, axes_json,
      profile_json, cost_estimate_usd, cost_cap_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'other',
    root.case_id,
    procedure.id,
    String(procedure.version),
    1,
    canonicalJson(root.axes),
    canonicalJson(root.profile),
    root.cost_estimate_usd,
    2,
  );
  db.prepare(
    'INSERT INTO dossier (id, case_id, facts, issues, timeline, finalized) VALUES (?, ?, ?, ?, ?, 1)',
  ).run('d', root.case_id, '', '', '');
  setAppState(db, 'config.default_provider', configured ? 'litellm' : 'mock');
  if (configured) {
    setAppState(db, 'config.default_model', 'proxy-alias');
    setAppState(db, 'config.litellm_base_url', configured.baseUrl);
  }
  setAppState(db, 'config.global_budget_usd', '3');
  strictV2Write(db, () => createStrictV2InitialHistory(db, input));
  strictV2Write(db, () => {
    const base = {
      rootId: 'root',
      generation: 1,
      workerPid: process.pid,
      processIdentity: 'test-process',
      handshakeNonceId: 'nonce',
      createdAt: 'later',
    };
    appendStrictV2Event(
      db,
      { ...base, operationId: 'drain', kind: 'drain', arguments: { state: 'drained' } },
      null,
    );
    appendStrictV2Event(db, { ...base, operationId: 'error', kind: 'error', arguments: {} }, null);
    db.exec(
      "UPDATE strict_v2_attempts SET state = 'draining' WHERE root_id = 'root'; UPDATE strict_v2_attempts SET state = 'drained', ended_at = 'later' WHERE root_id = 'root'; UPDATE runs SET status = 'errored' WHERE id = 'root'",
    );
  });
  return db;
}

function configureSnapshot(
  input: ReturnType<typeof strictV2InitialFixture>['input'],
  configured: { baseUrl: string; key: string },
) {
  const today = new Date().toISOString().slice(0, 10);
  const model = 'proxy-alias';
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
  const usage = { inputTokens: 10000, outputTokens: 0, source: 'estimate' as const };
  const inputRate =
    calculateCallCost({ modelId: model, pricingDate: today, usage }).inputCost * 100;
  const outputRate = calculateCallCost({
    modelId: model,
    pricingDate: today,
    usage: { ...usage, outputTokens: 1000000 },
  }).outputCost;
  const pricing = {
    version: 'token-v1' as const,
    inputUsdPerMillion: inputRate,
    outputUsdPerMillion: outputRate,
    policy: { ...policy.value },
  };
  input.snapshot.pricing = pricing;
  input.snapshot.run.pricing = pricing;
  input.snapshot.run.root.started_at = `${today}T00:00:00Z`;
  input.snapshot.run.children[0].started_at = `${today}T00:00:00Z`;
  Object.assign(input.snapshot.run.provider, {
    provider: 'litellm',
    baseUrl: configured.baseUrl,
    model,
    credentialScope: deriveStrictProviderCredentialScope({
      provider: 'litellm',
      baseUrl: configured.baseUrl,
      apiKey: configured.key,
    }),
    maxTokens: runOutputTokens(model),
    maxTokensField: 'max_tokens',
    timeoutMs: 600000,
  });
}

describe('production launch and pre-spawn resume budget contention', () => {
  it('serializes simultaneous launch and resume reservations across processes', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-production-budget-race-'));
    const path = join(directory, 'history.sqlite');
    const release = join(directory, 'release');
    const gate = join(directory, 'gate');
    const db = fixture(path);
    const workers: ReturnType<typeof startWorker>[] = [];
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: directory, LC_MOCK_TEST_GATE: gate };
    for (const key of Object.keys(env))
      if (
        key.startsWith('LC_CONFIG_') ||
        (key.startsWith('LC_MOCK_') && key !== 'LC_MOCK_TEST_GATE') ||
        /^(OPENAI|ANTHROPIC|LITELLM|GEMINI|MISTRAL)_/.test(key)
      )
        delete env[key];
    try {
      const preview = prepareStrictV2MockResumePreview(db, 'root');
      expect(preview.cleanBoundary).toBe(true);
      const launchReady = join(directory, 'launch-ready');
      const resumeReady = join(directory, 'resume-ready');
      workers.push(startWorker([path, 'race-launch', '-', launchReady, release], env));
      workers.push(
        startWorker([path, 'race-resume', preview.previewToken, resumeReady, release], env),
      );
      await waitFor(() => existsSync(launchReady) && existsSync(resumeReady), workers);
      writeFileSync(release, 'release');
      await waitFor(() => workers.every((worker) => worker.output().stdout.includes('\n')), []);
      const results = workers.map((worker) => JSON.parse(worker.output().stdout.trim()));
      expect(results.filter((result) => result.decision === 'accepted')).toHaveLength(1);
      expect(results.filter((result) => result.decision === 'rejected')).toEqual([
        expect.objectContaining({ code: 'budget_exceeded' }),
      ]);
      expect(sumRunningCaps(db)).toBe(2);
      expect(
        db
          .prepare("SELECT count(*) FROM runs WHERE parent_run_id IS NULL AND status = 'running'")
          .pluck()
          .get(),
      ).toBe(1);
      writeFileSync(gate, 'release');
      const exits = await Promise.all(workers.map(({ exit }) => exit));
      exits.forEach((exit, index) =>
        expect(exit, workers[index].output().stderr).toEqual({ code: 0, signal: null }),
      );
      expect(sumRunningCaps(db)).toBe(0);
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      for (const { child } of workers)
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await Promise.allSettled(workers.map(({ exit }) => exit));
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60000);

  it('refuses a production launch while a configured resume child is executing', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-production-active-resume-'));
    const path = join(directory, 'history.sqlite');
    const release = join(directory, 'release');
    const resumeReady = join(directory, 'resume-ready');
    const launchReady = join(directory, 'launch-ready');
    let pending: http.ServerResponse | undefined;
    let observeRequest!: () => void;
    const requestObserved = new Promise<void>((resolve) => {
      observeRequest = resolve;
    });
    const server = http.createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        if (!pending) {
          pending = response;
          observeRequest();
        } else {
          response.writeHead(200, {
            'content-type': 'application/json',
            'x-litellm-response-cost': '0.0001',
          });
          response.end(
            JSON.stringify({
              model: 'proxy-alias',
              choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'next' } }],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            }),
          );
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing address');
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    const key = 'local-budget-test-key';
    const scope = deriveStrictProviderCredentialScope({
      provider: 'litellm',
      baseUrl,
      apiKey: key,
    });
    const db = fixture(path, { baseUrl, key });
    const workers: ReturnType<typeof startWorker>[] = [];
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: directory, LITELLM_API_KEY: key };
    for (const name of Object.keys(env))
      if (name.startsWith('LC_CONFIG_') || name.startsWith('LC_MOCK_')) delete env[name];
    try {
      const preview = prepareStrictV2ResumePreview(db, 'root', {
        engineRevision: 'strict-worker-v1',
        pricingVersion: 'token-v1',
        credentialScope: scope,
      });
      expect(preview.cleanBoundary).toBe(true);
      workers.push(
        startWorker([path, 'configured-resume', preview.previewToken, resumeReady, scope], env),
      );
      await waitFor(() => existsSync(resumeReady) && pending !== undefined, workers);
      await requestObserved;
      expect(JSON.parse(readFileSync(resumeReady, 'utf8')).result.receipt.decision).toBe(
        'accepted',
      );
      expect(
        db
          .prepare(
            "SELECT count(*) FROM strict_v2_call_receipts WHERE root_id = 'root' AND generation = 2 AND phase = 'dispatch'",
          )
          .pluck()
          .get(),
      ).toBe(1);
      expect(sumRunningCaps(db)).toBe(2);
      setAppState(db, 'config.default_provider', 'mock');
      workers.push(startWorker([path, 'launch-refused', '-', launchReady, release], env));
      await waitFor(() => existsSync(launchReady), workers);
      expect(JSON.parse(readFileSync(launchReady, 'utf8')).code).toBe('budget_exceeded');
      expect(sumRunningCaps(db)).toBe(2);
      setAppState(db, 'config.default_provider', 'litellm');
      pending!.writeHead(200, {
        'content-type': 'application/json',
        'x-litellm-response-cost': '0.0001',
      });
      pending!.end(
        JSON.stringify({
          model: 'proxy-alias',
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'first' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
      writeFileSync(release, 'release');
      const exits = await Promise.all(workers.map(({ exit }) => exit));
      exits.forEach((exit, index) =>
        expect(exit, workers[index].output().stderr).toEqual({ code: 0, signal: null }),
      );
      expect(sumRunningCaps(db)).toBe(0);
      expect(
        db
          .prepare("SELECT count(*) FROM strict_v2_final_settlements WHERE root_id = 'root'")
          .pluck()
          .get(),
      ).toBe(1);
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    } finally {
      pending?.destroy();
      for (const { child } of workers)
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await Promise.allSettled(workers.map(({ exit }) => exit));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60000);

  it('refuses resume while a production launch holds its cap, then admits after settlement', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-production-mixed-budget-'));
    const path = join(directory, 'history.sqlite');
    const gate = join(directory, 'gate');
    const ready = join(directory, 'launch-ready');
    const resumeReady = join(directory, 'resume-ready');
    const db = fixture(path);
    const workers: ReturnType<typeof startWorker>[] = [];
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: directory };
    for (const key of Object.keys(env))
      if (
        key.startsWith('LC_CONFIG_') ||
        key.startsWith('LC_MOCK_') ||
        /^(OPENAI|ANTHROPIC|LITELLM|GEMINI|MISTRAL)_/.test(key)
      )
        delete env[key];
    try {
      const preview = prepareStrictV2MockResumePreview(db, 'root');
      expect(preview.cleanBoundary).toBe(true);
      workers.push(
        startWorker([path, 'launch', '-', ready, '-'], { ...env, LC_MOCK_TEST_GATE: gate }),
      );
      await waitFor(
        () =>
          existsSync(ready) &&
          Number(
            db
              .prepare(
                "SELECT count(*) FROM strict_v2_call_receipts WHERE root_id = 'other' AND phase = 'dispatch'",
              )
              .pluck()
              .get(),
          ) >= 2,
        workers,
      );
      expect(sumRunningCaps(db)).toBe(2);
      workers.push(startWorker([path, 'resume', preview.previewToken, resumeReady, '-'], env));
      await waitFor(() => existsSync(resumeReady), [workers[1]]);
      const refusal = JSON.parse(readFileSync(resumeReady, 'utf8')).result;
      expect(refusal).toMatchObject({
        replayed: false,
        receipt: { decision: 'rejected', code: 'budget_exceeded' },
      });
      expect(sumRunningCaps(db)).toBe(2);
      expect(
        db
          .prepare("SELECT count(*) FROM strict_v2_spawn_capabilities WHERE root_id = 'root'")
          .pluck()
          .get(),
      ).toBe(0);
      expect(await workers[1].exit, workers[1].output().stderr).toEqual({ code: 0, signal: null });
      writeFileSync(gate, 'release');
      expect(await workers[0].exit, workers[0].output().stderr).toEqual({ code: 0, signal: null });
      expect(JSON.parse(workers[0].output().stdout)).toMatchObject({ status: 'completed' });
      expect(sumRunningCaps(db)).toBe(0);
      expect(
        db
          .prepare("SELECT count(*) FROM strict_v2_final_settlements WHERE root_id = 'other'")
          .pluck()
          .get(),
      ).toBe(1);
      const newPreview = prepareStrictV2MockResumePreview(db, 'root');
      expect(newPreview.cleanBoundary).toBe(true);
      const acceptedReady = join(directory, 'accepted-ready');
      workers.push(
        startWorker(
          [path, 'resume', newPreview.previewToken, acceptedReady, '-', 'after-launch'],
          env,
        ),
      );
      expect(await workers[2].exit, workers[2].output().stderr).toEqual({
        code: 0,
        signal: null,
      });
      expect(JSON.parse(readFileSync(acceptedReady, 'utf8')).result).toMatchObject({
        replayed: false,
        receipt: { decision: 'accepted', generation: 2 },
      });
      expect(
        db
          .prepare(
            "SELECT count(*) FROM strict_v2_spawn_capability_bindings WHERE root_id = 'root'",
          )
          .pluck()
          .get(),
      ).toBe(1);
      expect(
        db
          .prepare("SELECT count(*) FROM strict_v2_final_settlements WHERE root_id = 'root'")
          .pluck()
          .get(),
      ).toBe(1);
      expect(sumRunningCaps(db)).toBe(0);
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      for (const { child } of workers)
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await Promise.allSettled(workers.map(({ exit }) => exit));
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60000);

  it('refuses a production launch while an accepted resume holds its cap, then launches after settlement', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-production-mixed-resume-first-'));
    const path = join(directory, 'history.sqlite');
    const release = join(directory, 'release');
    const resumeReady = join(directory, 'resume-ready');
    const launchReady = join(directory, 'launch-ready');
    const db = fixture(path);
    const workers: ReturnType<typeof startWorker>[] = [];
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: directory };
    for (const key of Object.keys(env))
      if (
        key.startsWith('LC_CONFIG_') ||
        key.startsWith('LC_MOCK_') ||
        /^(OPENAI|ANTHROPIC|LITELLM|GEMINI|MISTRAL)_/.test(key)
      )
        delete env[key];
    try {
      const preview = prepareStrictV2MockResumePreview(db, 'root');
      expect(preview.cleanBoundary).toBe(true);
      workers.push(
        startWorker([path, 'resume-hold', preview.previewToken, resumeReady, release], env),
      );
      await waitFor(() => existsSync(resumeReady), workers);
      expect(JSON.parse(readFileSync(resumeReady, 'utf8')).result).toMatchObject({
        replayed: false,
        receipt: { decision: 'accepted', generation: 2 },
      });
      expect(sumRunningCaps(db)).toBe(2);
      workers.push(startWorker([path, 'launch-refused', '-', launchReady, release], env));
      await waitFor(() => existsSync(launchReady), workers);
      expect(JSON.parse(readFileSync(launchReady, 'utf8')).code).toBe('budget_exceeded');
      expect(sumRunningCaps(db)).toBe(2);
      expect(db.prepare("SELECT status FROM runs WHERE id = 'other'").pluck().get()).toBe(
        'pending',
      );
      expect(
        db.prepare("SELECT count(*) FROM strict_v2_roots WHERE root_id = 'other'").pluck().get(),
      ).toBe(0);
      writeFileSync(release, 'release');
      const exits = await Promise.all(workers.map(({ exit }) => exit));
      exits.forEach((exit, index) =>
        expect(exit, workers[index].output().stderr).toEqual({ code: 0, signal: null }),
      );
      expect(
        db
          .prepare("SELECT count(*) FROM strict_v2_final_settlements WHERE root_id = 'root'")
          .pluck()
          .get(),
      ).toBe(1);
      expect(sumRunningCaps(db)).toBe(0);
      const finalReady = join(directory, 'final-launch-ready');
      workers.push(startWorker([path, 'launch', '-', finalReady, '-'], env));
      expect(await workers[2].exit, workers[2].output().stderr).toEqual({
        code: 0,
        signal: null,
      });
      expect(JSON.parse(workers[2].output().stdout)).toMatchObject({ status: 'completed' });
      expect(
        db
          .prepare("SELECT count(*) FROM strict_v2_final_settlements WHERE root_id = 'other'")
          .pluck()
          .get(),
      ).toBe(1);
      expect(sumRunningCaps(db)).toBe(0);
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      for (const { child } of workers)
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await Promise.allSettled(workers.map(({ exit }) => exit));
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60000);
});
