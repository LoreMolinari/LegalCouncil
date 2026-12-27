import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { claimStrictV2Execution } from '../../src/db/strict-v2-execution-claim.js';
import { admitExperimentalPricedStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-admission.js';
import {
  createGenerationPricingEvidence,
  validateGenerationPricingEvidence,
} from '../../src/engine/generation-pricing-evidence.js';
import { proposeGenerationPricing } from '../../src/engine/generation-pricing-proposal.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { deriveStrictProviderCredentialScope } from '../../src/services/strict-provider-credential-scope.js';
import { runOutputTokens } from '../../src/services/run-providers.js';
import { findProcedure } from '../../src/services/run-setup.js';
import { prepareStrictV2GenerationPricingPreview } from '../../src/services/strict-v2-resume-preview.js';
import { strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import type { StrictV2VerifiedGenerationPricing } from '../../src/types/strict-v2-replay-contract.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from '../db/strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const supervisorScript = fileURLToPath(
  new URL('./strict-v2-priced-supervisor-settlement-crash-worker.ts', import.meta.url),
);
const launchScript = fileURLToPath(
  new URL('./strict-v2-priced-supervisor-settlement-contender.ts', import.meta.url),
);
const key = 'priced-settlement-crash-test-key';
const context = (pricing: StrictV2VerifiedGenerationPricing) => ({
  ...pricing,
  dates: [],
  verifyDate: () => false,
});
const pricingContract = {
  validateEvidence: (
    evidence: Readonly<Record<string, unknown>>,
    identity: { rootId: string; generation: number },
  ) => validateGenerationPricingEvidence(evidence, identity).ok,
  verify: (
    history: Parameters<typeof verifyStrictV2GenerationHistory>[0],
    binding: Parameters<typeof verifyStrictV2GenerationHistory>[1],
    pricing: StrictV2VerifiedGenerationPricing,
  ) => verifyStrictV2GenerationHistory(history, binding, context(pricing)),
  validate: (
    history: Parameters<typeof validateStrictV2GenerationPolicy>[0],
    binding: Parameters<typeof validateStrictV2GenerationPolicy>[1],
    mode: Parameters<typeof validateStrictV2GenerationPolicy>[2],
    pricing: StrictV2VerifiedGenerationPricing,
  ) => validateStrictV2GenerationPolicy(history, binding, mode, context(pricing)),
};

function startWorker(script: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [viteNode, script, ...args], { env, stdio: 'pipe' });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const result = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    },
  );
  return { child, result, output: () => ({ stdout, stderr }) };
}

// The supervised run makes about 23 priced calls and replays its history on each (8 s on an idle
// machine), so the barriers allow for a loaded machine.
const BARRIER_MS = 60_000;

async function waitFor(predicate: () => boolean, worker: ReturnType<typeof startWorker>) {
  const deadline = Date.now() + BARRIER_MS;
  while (!predicate()) {
    if (worker.child.exitCode !== null || worker.child.signalCode !== null || Date.now() > deadline)
      throw new Error(
        `Worker did not reach barrier: ${JSON.stringify({
          ...worker.output(),
          code: worker.child.exitCode,
          signal: worker.child.signalCode,
          timedOut: Date.now() > deadline,
        })}`,
      );
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('priced supervisor settlement crash racing a launch', () => {
  it.each(['before-observed-exit', 'during-settlement'] as const)(
    '%s: retains the reservation when the supervisor dies',
    async (crashPoint) => {
      const directory = mkdtempSync(join(tmpdir(), 'strict-priced-settlement-crash-'));
      const path = join(directory, 'history.sqlite');
      const inputPath = join(directory, 'admission.json');
      const ready = join(directory, 'ready');
      const start = join(directory, 'start');
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: directory, LITELLM_API_KEY: key };
      for (const name of Object.keys(env)) {
        if (name.startsWith('LC_CONFIG_') || name.startsWith('LC_MOCK_')) delete env[name];
      }
      const workers: ReturnType<typeof startWorker>[] = [];
      let db: Database.Database | undefined;
      let requests = 0;
      let heldResponse: http.ServerResponse | undefined;
      const server = http.createServer((request, response) => {
        request.resume();
        request.on('end', () => {
          requests++;
          if (crashPoint === 'before-observed-exit') {
            heldResponse = response;
            return;
          }
          response.end(
            JSON.stringify({
              model: 'gpt-6-astra',
              choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'next' } }],
              usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
            }),
          );
        });
      });
      try {
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing server address');
        const baseUrl = `http://127.0.0.1:${address.port}/v1`;
        const date = new Date().toISOString().slice(0, 10);
        const scope = deriveStrictProviderCredentialScope({
          provider: 'litellm',
          baseUrl,
          apiKey: key,
        });
        const compatibility = {
          engineRevision: 'strict-worker-v1' as const,
          pricingVersion: 'token-v1' as const,
          credentialScope: scope,
        };
        const fixture = strictV2InitialFixture(path);
        db = fixture.db;
        const { input } = fixture;
        const evidence = createGenerationPricingEvidence(
          { rootId: 'root', generation: 2 },
          {
            provider: 'litellm',
            model: 'gpt-6-astra',
            validFrom: date,
            validThrough: date,
            maxInputTokens: 300_000,
            maxOutputTokens: runOutputTokens('gpt-6-astra'),
            cacheMode: 'included-in-input-no-storage',
          },
        );
        if (!evidence.ok || evidence.value.kind !== 'proxy-estimate') throw new Error('No pricing');
        const policy = evidence.value.policy;
        const frozen = {
          version: 'token-v1' as const,
          inputUsdPerMillion: evidence.value.rates.inputUsdPerMillion,
          outputUsdPerMillion: evidence.value.rates.outputUsdPerMillion,
          policy: JSON.parse(strictV2Encode(policy).json),
        };
        input.snapshot.pricing = frozen;
        input.snapshot.run.pricing = frozen;
        input.snapshot.run.root.started_at = `${date}T00:00:00.000Z`;
        input.snapshot.run.root.cost_cap_usd = 20;
        input.snapshot.run.children[0].cost_cap_usd = 20;
        Object.assign(input.snapshot.run.provider, {
          provider: 'litellm',
          baseUrl,
          model: policy.model,
          maxTokens: policy.maxOutputTokens,
          maxTokensField: 'max_tokens',
          timeoutMs: 600000,
          credentialScope: scope,
        });
        const procedure = structuredClone(findProcedure('civil_ordinary'));
        input.snapshot.run.procedure = procedure;
        for (const run of [input.snapshot.run.root, ...input.snapshot.run.children]) {
          run.procedure_id = procedure.id;
          run.procedure_version = procedure.version;
        }
        const machine = createMachineState(procedure, input.snapshot.run.root.profile, []);
        machine.status = 'running';
        input.checkpoints[0].machine = save(machine, 0);
        db.prepare(
          "UPDATE runs SET cost_cap_usd = 20, procedure_id = ?, procedure_version = ? WHERE id IN ('root', 'child')",
        ).run(procedure.id, String(procedure.version));
        publishAcceptedActorHistory(db, input, {
          version: 'strict-dispatch-proxy-estimate-v1',
          bodySha256: 'a'.repeat(64),
          requestBytes: 100,
          proxyCostEstimateUsd: 19,
        });
        setAppState(db, 'config.global_budget_usd', '21');
        setAppState(db, 'config.default_provider', 'litellm');
        setAppState(db, 'config.default_model', policy.model);
        setAppState(db, 'config.litellm_base_url', baseUrl);
        vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', undefined);
        const preview = prepareStrictV2GenerationPricingPreview(db, 'root', compatibility, date);
        expect(preview.preview.cleanBoundary).toBe(true);
        if (!preview.pricing?.ok) throw new Error('Missing priced preview');
        const admission = admitExperimentalPricedStrictV2Prespawn(
          db,
          {
            version: 2,
            rootId: 'root',
            requestId: 'priced-settlement-crash',
            previewToken: preview.pricing.previewToken,
            approvedCapUsd: 20,
            confirmCost: true,
            acknowledgeUncertainCharges: true,
          },
          {
            compatibility,
            validate: validateStrictV2History,
            generations: {
              replay: replayStrictV2Generations,
              verify: verifyStrictV2GenerationHistory,
            },
            validateGenerations: validateStrictV2GenerationPolicy,
          },
          {
            propose: (snapshot, rootId, generation, baseToken) =>
              proposeGenerationPricing(snapshot, rootId, generation, baseToken, date),
            pricing: pricingContract,
          },
          readStrictV2AdmissionBudget,
        );
        expect(admission).toMatchObject({
          replayed: false,
          receipt: { decision: 'accepted', generation: 2 },
        });
        if (admission.replayed || !admission.capability) throw new Error('Missing capability');
        expect(sumRunningCaps(db)).toBe(20);
        writeFileSync(
          inputPath,
          JSON.stringify({ capability: admission.capability, credentialScope: scope }),
        );
        db.prepare(
          `INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs, axes_json,
          profile_json, cost_estimate_usd, cost_cap_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          'other',
          'case',
          'p',
          '1',
          1,
          '[]',
          JSON.stringify(input.snapshot.run.root.profile),
          1,
          2,
        );
        db.prepare(
          'INSERT INTO dossier (id, case_id, facts, issues, timeline, finalized) VALUES (?, ?, ?, ?, ?, 1)',
        ).run('d', 'case', '', '', '');
        db.close();
        db = undefined;

        const contender = startWorker(
          launchScript,
          [path, ready, start, String(3 * BARRIER_MS)],
          env,
        );
        workers.push(contender);
        await waitFor(() => existsSync(ready), contender);
        const supervisor = startWorker(supervisorScript, [path, inputPath], env);
        workers.push(supervisor);
        await waitFor(
          () =>
            crashPoint === 'during-settlement'
              ? supervisor.output().stdout.includes('settlement-root-written\n')
              : requests > 0,
          supervisor,
        );
        expect(supervisor.output().stdout).toMatch(/ready \d+\n/);
        if (crashPoint === 'during-settlement') expect(requests).toBeGreaterThan(1);

        db = new Database(path, { fileMustExist: true, timeout: 0 });
        prepareStrictV2Writer(db);
        const attempt = db
          .prepare(
            "SELECT worker_pid, state FROM strict_v2_attempts WHERE root_id = 'root' AND generation = 2",
          )
          .get() as { worker_pid: number; state: string };
        if (crashPoint === 'during-settlement') expect(attempt.state).toBe('drained');
        expect(attempt.worker_pid).toBeGreaterThan(0);
        expect(attempt.worker_pid).not.toBe(supervisor.child.pid);
        expect(supervisor.output().stdout).toContain(`ready ${attempt.worker_pid}\n`);
        if (crashPoint === 'during-settlement')
          expect(() => process.kill(attempt.worker_pid, 0)).toThrow();
        expect(sumRunningCaps(db)).toBe(20);
        expect(db.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get()).toBe(
          0,
        );
        if (crashPoint === 'during-settlement')
          expect(() => db!.exec('BEGIN IMMEDIATE')).toThrow(/database is locked/);
        db.close();
        db = undefined;
        if (crashPoint === 'during-settlement') {
          writeFileSync(start, 'go');
          await waitFor(() => contender.output().stdout.includes('attempting\n'), contender);
          await new Promise((resolve) => setTimeout(resolve, 200));
          expect(contender.child.exitCode).toBeNull();
          expect(contender.child.signalCode).toBeNull();
        }
        expect(supervisor.child.kill('SIGKILL')).toBe(true);
        expect(await supervisor.result).toEqual({ code: null, signal: 'SIGKILL' });
        if (crashPoint === 'before-observed-exit') {
          heldResponse?.destroy();
          writeFileSync(start, 'go');
        }
        expect(await contender.result, contender.output().stderr).toEqual({
          code: 1,
          signal: null,
        });
        expect(contender.output().stderr).toMatch(/global budget exceeded/i);
        expect(contender.output().stdout).not.toContain('accepted');

        db = new Database(path, { fileMustExist: true });
        prepareStrictV2Writer(db);
        expect(sumRunningCaps(db)).toBe(20);
        expect(
          db
            .prepare(
              "SELECT id, status FROM runs WHERE id IN ('root', 'child', 'other') ORDER BY id",
            )
            .all(),
        ).toEqual([
          { id: 'child', status: 'running' },
          { id: 'other', status: 'pending' },
          { id: 'root', status: 'running' },
        ]);
        expect(db.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get()).toBe(
          0,
        );
        if (crashPoint === 'during-settlement') {
          expect(
            db
              .prepare(
                'SELECT phase FROM strict_v2_call_receipts WHERE generation = 2 ORDER BY rowid',
              )
              .pluck()
              .all(),
          ).toEqual(Array.from({ length: requests }, () => ['dispatch', 'success']).flat());
          expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(requests + 1);
          expect(db.prepare('SELECT count(*) FROM cost_events').pluck().get()).toBe(requests + 1);
          expect(
            db
              .prepare(
                "SELECT state FROM strict_v2_attempts WHERE root_id = 'root' AND generation = 2",
              )
              .pluck()
              .get(),
          ).toBe('drained');
          const claim = claimStrictV2Execution(db, 'root');
          claim.release();
        }
        expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(db.pragma('foreign_key_check')).toEqual([]);
      } finally {
        for (const { child } of workers)
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await Promise.allSettled(workers.map(({ result }) => result));
        if (db?.open) db.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        vi.unstubAllEnvs();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    4 * BARRIER_MS,
  );
});
