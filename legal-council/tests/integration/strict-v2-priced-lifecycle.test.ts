import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { findGenerationPricingEvidence } from '../../src/db/generation-pricing-evidence.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { claimStrictV2Execution } from '../../src/db/strict-v2-execution-claim.js';
import { admitExperimentalPricedStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-admission.js';
import { verifyStrictV2PrespawnObservedBinding } from '../../src/db/strict-v2-prespawn-observed-binding.js';
import { settleExperimentalStrictV2PricedRoot } from '../../src/db/strict-v2-priced-root-settlement.js';
import { readExperimentalStrictV2PricedSettlement } from '../../src/db/strict-v2-priced-settlement.js';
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
import { verifyStrictV2PricedFinalSettlement } from '../../src/engine/strict-validator-v2-settlement.js';
import { deriveStrictProviderCredentialScope } from '../../src/services/strict-provider-credential-scope.js';
import { runOutputTokens } from '../../src/services/run-providers.js';
import { findProcedure } from '../../src/services/run-setup.js';
import { superviseExperimentalPricedStrictV2PrespawnConfigured } from '../../src/services/strict-v2-prespawn-priced-supervisor.js';
import { sendStrictV2PrespawnCapability } from '../../src/services/strict-v2-prespawn-ipc.js';
import { sendStrictV2PrespawnStart } from '../../src/services/strict-v2-prespawn-start.js';
import { prepareStrictV2GenerationPricingPreview } from '../../src/services/strict-v2-resume-preview.js';
import { startStrictV2Child } from '../../src/services/strict-v2-startup-protocol.js';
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
const worker = fileURLToPath(new URL('./strict-v2-priced-lifecycle-worker.ts', import.meta.url));
const key = 'priced-lifecycle-test-key';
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
const validateSettlement = (
  input: Parameters<typeof verifyStrictV2PricedFinalSettlement>[0],
  binding: Parameters<typeof verifyStrictV2PricedFinalSettlement>[1],
  pricing: StrictV2VerifiedGenerationPricing,
) => verifyStrictV2PricedFinalSettlement(input, binding, context(pricing));

describe('file-backed generation-priced lifecycle', () => {
  it.each(['direct', 'supervised', 'killed', 'changed-model', 'changed-endpoint'] as const)(
    '%s: admits, binds, executes and settles the observed resumed child',
    async (mode) => {
      const directory = mkdtempSync(join(tmpdir(), 'strict-priced-lifecycle-'));
      let requests = 0;
      let requestReceived!: () => void;
      let releaseResponse!: () => void;
      const received = new Promise<void>((resolve) => {
        requestReceived = resolve;
      });
      const server = http.createServer((request, response) => {
        request.resume();
        request.on('end', () => {
          requests++;
          const respond = () =>
            response.end(
              JSON.stringify({
                model: 'gpt-6-astra',
                choices: [
                  { finish_reason: 'stop', message: { role: 'assistant', content: 'next' } },
                ],
                usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
              }),
            );
          if (requests === 1) {
            releaseResponse = respond;
            requestReceived();
          } else respond();
        });
      });
      let child: ChildProcess | undefined;
      let exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;
      let control:
        ReturnType<typeof superviseExperimentalPricedStrictV2PrespawnConfigured> | undefined;
      let db: ReturnType<typeof strictV2InitialFixture>['db'] | undefined;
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
        const initial = strictV2InitialFixture(join(directory, 'history.sqlite'));
        db = initial.db;
        const { input } = initial;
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
        setAppState(db, 'config.global_budget_usd', '50');
        setAppState(db, 'config.default_provider', 'litellm');
        setAppState(db, 'config.default_model', policy.model);
        setAppState(db, 'config.litellm_base_url', baseUrl);
        vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', undefined);
        const preview = prepareStrictV2GenerationPricingPreview(db, 'root', compatibility, date);
        expect(preview.preview.cleanBoundary).toBe(true);
        if (!preview.pricing?.ok) throw new Error('Missing priced preview');
        const approval = {
          version: 2 as const,
          rootId: 'root',
          requestId: 'priced-lifecycle',
          previewToken: preview.pricing.previewToken,
          approvedCapUsd: 20,
          confirmCost: true as const,
          acknowledgeUncertainCharges: true as const,
        };
        const admission = admitExperimentalPricedStrictV2Prespawn(
          db,
          approval,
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
        expect(findGenerationPricingEvidence(db, 'root', 2)?.evidence).toEqual(evidence.value);
        expect(
          db.prepare('SELECT state, worker_pid FROM strict_v2_attempts WHERE generation = 2').get(),
        ).toEqual({ state: 'unbound', worker_pid: null });
        expect(sumRunningCaps(db)).toBe(20);

        if (mode === 'changed-model') setAppState(db, 'config.default_model', 'changed');
        if (mode === 'changed-endpoint')
          setAppState(db, 'config.litellm_base_url', 'http://127.0.0.1:1/v1');
        if (mode !== 'direct') {
          vi.stubEnv('LITELLM_API_KEY', key);
          if (mode === 'changed-model' || mode === 'changed-endpoint') {
            expect(() =>
              superviseExperimentalPricedStrictV2PrespawnConfigured(
                db!,
                { rootId: 'root', generation: 2 },
                admission.capability!,
                scope,
                { tokensPerByte: 1, framingTokens: 100 },
                10000,
              ),
            ).toThrow();
            expect(requests).toBe(0);
            expect(sumRunningCaps(db)).toBe(20);
            expect(
              db.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get(),
            ).toBe(0);
            return;
          }
          control = superviseExperimentalPricedStrictV2PrespawnConfigured(
            db,
            { rootId: 'root', generation: 2 },
            admission.capability,
            scope,
            { tokensPerByte: 1, framingTokens: 100 },
            10000,
          );
          const identity = await control.ready;
          expect(identity.pid).not.toBe(process.pid);
          await Promise.race([
            received,
            control.done.then((result) => {
              throw new Error(`Child stopped before dispatch: ${JSON.stringify(result)}`);
            }),
          ]);
          expect(() => claimStrictV2Execution(db!, 'root')).toThrow();
          expect(sumRunningCaps(db)).toBe(20);
          if (mode === 'killed') {
            process.kill(identity.pid, 'SIGKILL');
            expect(await control.done).toEqual({ status: 'reservation_retained' });
            expect(sumRunningCaps(db)).toBe(20);
            expect(
              db.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get(),
            ).toBe(0);
            expect(
              db
                .prepare(
                  'SELECT phase FROM strict_v2_call_receipts WHERE generation = 2 ORDER BY rowid',
                )
                .pluck()
                .all(),
            ).toEqual(['dispatch']);
            return;
          }
          releaseResponse();
          expect(await control.done).toMatchObject({
            status: 'settled',
            workerStatus: 'completed',
          });
          expect(requests).toBeGreaterThan(1);
          expect(sumRunningCaps(db)).toBe(0);
          expect(
            readExperimentalStrictV2PricedSettlement(
              db,
              'root',
              compatibility,
              pricingContract,
              validateSettlement,
            ),
          ).toMatchObject({ workerPid: identity.pid, status: 'completed', capUsd: 20 });
          expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(requests + 1);
          return;
        }
        child = spawn(process.execPath, [viteNode, worker], {
          stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
          env: { ...process.env, LITELLM_API_KEY: key },
        });
        let stderr = '';
        child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
        exited = new Promise((resolve, reject) => {
          child!.once('error', reject);
          child!.once('close', (code, signal) => resolve({ code, signal }));
        });
        const identity = await startStrictV2Child(
          child,
          { failed: false, exited: false, stopRequested: false },
          { databasePath: db.name, credentialScope: scope },
          { rootId: 'root', generation: 2 },
          5000,
        );
        const boundMessage = new Promise<unknown>((resolve) => {
          child!.on('message', (message) => {
            if (
              message &&
              typeof message === 'object' &&
              'protocol' in message &&
              message.protocol === 'legal-council-strict-v2-prespawn-bound-1'
            )
              resolve(message);
          });
        });
        await sendStrictV2PrespawnCapability(child, identity, admission.capability);
        const bound = await Promise.race([
          boundMessage,
          exited.then((exit) => {
            throw new Error(`Child exited before binding: ${JSON.stringify(exit)} ${stderr}`);
          }),
        ]);
        expect(bound).toEqual({
          protocol: 'legal-council-strict-v2-prespawn-bound-1',
          kind: 'bound',
          ...identity,
        });
        const handshakeNonceId = verifyStrictV2PrespawnObservedBinding(db, identity);
        const lease = {
          rootId: 'root',
          generation: 2,
          workerPid: identity.pid,
          processIdentity: identity.processIdentity,
          handshakeNonceId,
        };
        expect(identity.pid).not.toBe(process.pid);
        expect(() => claimStrictV2Execution(db!, 'root')).toThrow();
        await sendStrictV2PrespawnStart(child, identity);
        await Promise.race([
          received,
          exited.then((exit) => {
            throw new Error(`Child exited before dispatch: ${JSON.stringify(exit)} ${stderr}`);
          }),
        ]);
        expect(() => claimStrictV2Execution(db!, 'root')).toThrow();
        expect(sumRunningCaps(db)).toBe(20);
        expect(db.prepare('SELECT count(*) FROM strict_v2_final_settlements').pluck().get()).toBe(
          0,
        );
        releaseResponse();
        expect(await exited, stderr).toEqual({ code: 0, signal: null });
        expect(requests).toBeGreaterThan(1);
        expect(
          db.prepare('SELECT generation, state FROM strict_v2_attempts ORDER BY generation').all(),
        ).toEqual([
          { generation: 1, state: 'drained' },
          { generation: 2, state: 'drained' },
        ]);
        expect(
          db
            .prepare(
              'SELECT phase FROM strict_v2_call_receipts WHERE generation = 2 ORDER BY rowid',
            )
            .pluck()
            .all(),
        ).toEqual(Array.from({ length: requests }, () => ['dispatch', 'success']).flat());
        const dispatch = db
          .prepare(
            "SELECT arguments_bytes FROM strict_v2_journal WHERE generation = 2 AND operation_type = 'call_dispatch'",
          )
          .get() as { arguments_bytes: Buffer };
        expect(JSON.parse(dispatch.arguments_bytes.toString())).toMatchObject({
          arguments: {
            receipt: {
              bound: { version: 'strict-dispatch-proxy-estimate-v2', pricingDate: date },
            },
          },
        });
        expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(requests + 1);
        const estimate =
          (2 * evidence.value.rates.inputUsdPerMillion + evidence.value.rates.outputUsdPerMillion) /
          1_000_000;
        const costs = db
          .prepare('SELECT cost_usd FROM cost_events ORDER BY rowid')
          .pluck()
          .all() as number[];
        expect(costs).toHaveLength(requests + 1);
        expect(costs[1]).toBe(estimate);
        const receipt = settleExperimentalStrictV2PricedRoot(
          db,
          lease,
          compatibility,
          pricingContract,
          validateSettlement,
        );
        expect(receipt).toMatchObject({
          version: 2,
          ...lease,
          status: 'completed',
          capUsd: 20,
          children: [{ id: 'child', status: 'completed' }],
          spendUsd: costs.reduce((total, cost) => total + cost, 0),
        });
        expect(
          readExperimentalStrictV2PricedSettlement(
            db,
            'root',
            compatibility,
            pricingContract,
            validateSettlement,
          ),
        ).toEqual(receipt);
        expect(sumRunningCaps(db)).toBe(0);
        expect(
          db
            .prepare("SELECT status FROM runs WHERE id IN ('root', 'child') ORDER BY id")
            .pluck()
            .all(),
        ).toEqual(['completed', 'completed']);
      } finally {
        control?.stop();
        if (control) await control.done;
        if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        if (exited) await exited.catch(() => undefined);
        db?.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        vi.unstubAllEnvs();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    30000,
  );
});
