import http from 'node:http';
import type Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recordGenerationPricingEvidence } from '../../src/db/generation-pricing-evidence.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { appendStrictV2Event } from '../../src/db/strict-v2-journal.js';
import { createGenerationPricingEvidence } from '../../src/engine/generation-pricing-evidence.js';
import { estimateHistoricalStrictV2Pricing } from '../../src/engine/strict-v2-pricing.js';
import { strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import { bindStrictPreparedHttpTransportForGeneration } from '../../src/services/strict-http-transport.js';
import { deriveStrictProviderCredentialScope } from '../../src/services/strict-provider-credential-scope.js';
import {
  runExperimentalGenerationPricedOwnedConfiguredLifecycle,
  runStrictV2OwnedConfiguredLifecycle,
} from '../../src/services/strict-v2-owned-configured-lifecycle.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from '../db/strict-v2-accepted-fixture.js';

const date = new Date().toISOString().slice(0, 10);
const nextDate = new Date(`${date}T00:00:00.000Z`);
nextDate.setUTCDate(nextDate.getUTCDate() + 1);
const nextDateIso = nextDate.toISOString().slice(0, 10);
const key = 'test-key';
const baseUrl = 'https://example.test/v1';
const scope = deriveStrictProviderCredentialScope({ provider: 'openai', baseUrl, apiKey: key });
let db: Database.Database | undefined;
const servers: http.Server[] = [];

function fixture(
  marker: 'valid' | 'missing' | 'mismatch' = 'valid',
  providerUrl = baseUrl,
  cap = 20,
): Database.Database {
  const initial = strictV2InitialFixture();
  db = initial.db;
  const credentialScope = deriveStrictProviderCredentialScope({
    provider: 'openai',
    baseUrl: providerUrl,
    apiKey: key,
  });
  const created = createGenerationPricingEvidence(
    { rootId: 'root', generation: 2 },
    {
      provider: 'openai',
      model: 'gpt-6-astra',
      validFrom: date,
      validThrough: date,
      maxInputTokens: 300_000,
      maxOutputTokens: 10_000,
      cacheMode: 'included-in-input-no-storage',
    },
  );
  if (!created.ok || created.value.kind !== 'catalog-bound') throw new Error('Missing pricing');
  const policy = created.value.policy;
  const pricing = {
    version: 'token-v1' as const,
    inputUsdPerMillion: policy.inputUsdPerMillion,
    outputUsdPerMillion: policy.outputUsdPerMillion,
    policy: JSON.parse(strictV2Encode(policy).json),
  };
  initial.input.snapshot.pricing = pricing;
  initial.input.snapshot.run.pricing = pricing;
  initial.input.snapshot.run.root.started_at = `${date}T00:00:00.000Z`;
  initial.input.snapshot.run.root.cost_cap_usd = cap;
  initial.input.snapshot.run.children[0].cost_cap_usd = cap;
  initial.input.snapshot.run.provider.baseUrl = providerUrl;
  initial.input.snapshot.run.provider.model = policy.model;
  initial.input.snapshot.run.provider.maxTokens = policy.maxOutputTokens;
  initial.input.snapshot.run.provider.maxTokensField = 'max_completion_tokens';
  initial.input.snapshot.run.provider.credentialScope = credentialScope;
  initial.input.snapshot.run.procedure.phases[0].turns.push({
    actor: 'a',
    act: 'second',
    when: 'true',
  });
  db.prepare("UPDATE runs SET cost_cap_usd = ? WHERE id IN ('root', 'child')").run(cap);
  publishAcceptedActorHistory(db, initial.input);
  const approval = {
    version: 2,
    rootId: 'root',
    requestId: 'request-2',
    previewToken: 'preview-2',
    approvedCapUsd: cap,
    confirmCost: true,
    acknowledgeUncertainCharges: true,
  };
  const receipt = {
    approval,
    decision: 'accepted',
    code: 'accepted',
    generation: 2,
    decidedAt: 'later',
  };
  const approvalBytes = strictV2Encode(approval);
  const receiptBytes = strictV2Encode(receipt);
  const evidenceDigest = strictV2Encode(created.value).sha256;
  strictV2Write(db, () => {
    db!
      .prepare("UPDATE runs SET status = 'running', owner_pid = ? WHERE id = 'root'")
      .run(process.pid);
    db!
      .prepare(
        "INSERT INTO strict_v2_attempts VALUES ('root', 2, ?, 'owner-2', 'nonce-2', 'active', 'later', NULL)",
      )
      .run(process.pid);
    db!
      .prepare('INSERT INTO strict_v2_resume_decisions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        'root',
        approval.requestId,
        Buffer.from(approvalBytes.json),
        approvalBytes.sha256,
        'accepted',
        'accepted',
        Buffer.from(receiptBytes.json),
        receiptBytes.sha256,
        2,
        'later',
      );
    db!.prepare("UPDATE strict_v2_roots SET active_generation = 2 WHERE root_id = 'root'").run();
    appendStrictV2Event(
      db!,
      {
        rootId: 'root',
        generation: 2,
        workerPid: process.pid,
        processIdentity: 'owner-2',
        handshakeNonceId: 'nonce-2',
        operationId: 'resume-2',
        kind: 'resume',
        arguments: {
          requestId: approval.requestId,
          previewToken: approval.previewToken,
          approvedCapUsd: approval.approvedCapUsd,
          ...(marker === 'missing'
            ? {}
            : { generationPricingSha256: marker === 'valid' ? evidenceDigest : '0'.repeat(64) }),
        },
        createdAt: 'later',
      },
      null,
    );
    recordGenerationPricingEvidence(db!, {
      rootId: 'root',
      generation: 2,
      evidence: created.value,
    });
  });
  return db;
}

afterEach(async () => {
  db?.close();
  db = undefined;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.closeAllConnections();
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    ),
  );
});

describe('experimental generation-priced HTTP binding', () => {
  it('selects verified persisted evidence for the active generation', async () => {
    vi.setSystemTime(new Date(`${date}T12:00:00Z`));
    const transport = bindStrictPreparedHttpTransportForGeneration(
      fixture(),
      'root',
      2,
      scope,
      key,
    );
    const request = transport.prepare(
      { role: 'judge', tier: 1, prompt: 'facts', schema: 'sentenza' },
      { tokensPerByte: 1, framingTokens: 100 },
    );
    expect(request.date).toBe(date);
    expect(JSON.parse(request.body)).toMatchObject({
      model: 'gpt-6-astra',
      max_completion_tokens: 10_000,
    });
    await transport.close();
  });

  it.each(['missing', 'mismatch'] as const)('rejects a %s journal marker', (marker) => {
    vi.setSystemTime(new Date(`${date}T12:00:00Z`));
    expect(() =>
      bindStrictPreparedHttpTransportForGeneration(fixture(marker), 'root', 2, scope, key),
    ).toThrow();
  });

  it('rejects wrong generation, credential, day and an enclosing transaction', () => {
    vi.setSystemTime(new Date(`${date}T12:00:00Z`));
    const database = fixture();
    expect(() =>
      bindStrictPreparedHttpTransportForGeneration(database, 'root', 1, scope, key),
    ).toThrow();
    expect(() =>
      bindStrictPreparedHttpTransportForGeneration(database, 'root', 2, scope, 'wrong-key'),
    ).toThrow();
    expect(() =>
      database.transaction(() =>
        bindStrictPreparedHttpTransportForGeneration(database, 'root', 2, scope, key),
      )(),
    ).toThrow();
    vi.setSystemTime(new Date(`${nextDateIso}T12:00:00Z`));
    expect(() =>
      bindStrictPreparedHttpTransportForGeneration(database, 'root', 2, scope, key),
    ).toThrow();
  });
});

describe('experimental generation-priced owned lifecycle', () => {
  it.each(['success', 'cap', 'failure'] as const)(
    'handles a priced provider %s without settling the root',
    async (scenario) => {
      let requests = 0;
      const server = http.createServer((request, response) => {
        requests++;
        request.resume();
        request.on('end', () => {
          response.statusCode = scenario === 'failure' ? 503 : 200;
          response.end(
            JSON.stringify({
              model: 'gpt-6-astra',
              choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
              usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
            }),
          );
        });
      });
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No listening address');
      const providerUrl = `http://127.0.0.1:${address.port}/v1`;
      const credentialScope = deriveStrictProviderCredentialScope({
        provider: 'openai',
        baseUrl: providerUrl,
        apiKey: key,
      });
      vi.setSystemTime(new Date(`${date}T12:00:00Z`));
      vi.stubEnv('OPENAI_API_KEY', key);
      const database = fixture('valid', providerUrl, scenario === 'cap' ? 0.001 : 20);
      const owner = { pid: process.pid, processIdentity: 'owner-2', handshakeId: 'nonce-2' };
      const releaseAfterDrain = vi.fn();
      const result = await runExperimentalGenerationPricedOwnedConfiguredLifecycle(
        database,
        {
          rootId: 'root',
          generation: 2,
          owner,
          handoff: {
            evidence: { ...owner, rootId: 'root', generation: 2 },
            databaseIdentity: `provider-${scenario}`,
            assertHeld: vi.fn(),
            releaseAfterDrain,
          },
          reserve: vi.fn(),
        },
        credentialScope,
        { tokensPerByte: 1, framingTokens: 100 },
        new AbortController().signal,
      );
      expect(result.status).toBe(
        scenario === 'success' ? 'completed' : scenario === 'cap' ? 'stopped_at_cap' : 'uncertain',
      );
      expect(requests).toBe(scenario === 'cap' ? 0 : 1);
      expect(releaseAfterDrain).toHaveBeenCalledTimes(scenario === 'failure' ? 0 : 1);
      expect(
        database.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
      ).toBe(scenario === 'failure' ? 'active' : 'drained');
      expect(database.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe(
        'running',
      );
      const receipts = database
        .prepare('SELECT phase FROM strict_v2_call_receipts WHERE generation = 2 ORDER BY rowid')
        .pluck()
        .all();
      expect(receipts).toEqual(
        scenario === 'cap'
          ? []
          : scenario === 'success'
            ? ['dispatch', 'success']
            : ['dispatch', 'failure'],
      );
      if (scenario === 'success') {
        const evidence = createGenerationPricingEvidence(
          { rootId: 'root', generation: 2 },
          {
            provider: 'openai',
            model: 'gpt-6-astra',
            validFrom: date,
            validThrough: date,
            maxInputTokens: 300_000,
            maxOutputTokens: 10_000,
            cacheMode: 'included-in-input-no-storage',
          },
        );
        if (!evidence.ok || evidence.value.kind !== 'catalog-bound')
          throw new Error('Missing pricing');
        const estimate = estimateHistoricalStrictV2Pricing(evidence.value.policy, {
          inputTokens: 2,
          outputTokens: 1,
          date,
        });
        if (!estimate.ok) throw new Error('Missing estimate');
        expect(
          database
            .prepare("SELECT cost_usd FROM cost_events WHERE run_id = 'child' ORDER BY rowid DESC")
            .pluck()
            .get(),
        ).toBe(estimate.value.costUsd);
      }
    },
  );

  it.each(['priced', 'legacy', 'credential', 'marker', 'day', 'ownership'] as const)(
    'keeps the lifecycle isolated and fail-closed for %s',
    async (scenario) => {
      vi.setSystemTime(new Date(`${date}T12:00:00Z`));
      vi.stubEnv('OPENAI_API_KEY', scenario === 'credential' ? 'wrong-key' : key);
      const database = fixture(scenario === 'marker' ? 'mismatch' : 'valid');
      if (scenario === 'day') vi.setSystemTime(new Date(`${nextDateIso}T12:00:00Z`));
      const owner = { pid: process.pid, processIdentity: 'owner-2', handshakeId: 'nonce-2' };
      const releaseAfterDrain = vi.fn();
      let ownershipChecks = 0;
      const assertHeld = vi.fn(() => {
        ownershipChecks++;
        if (scenario === 'ownership' && ownershipChecks > 1) throw new Error('Lost ownership');
      });
      const child = {
        rootId: 'root',
        generation: 2,
        owner,
        handoff: {
          evidence: { ...owner, rootId: 'root', generation: 2 },
          databaseIdentity: `priced-${scenario}`,
          assertHeld,
          releaseAfterDrain,
        },
        reserve: vi.fn(),
      };
      const lifecycle =
        scenario === 'legacy'
          ? runStrictV2OwnedConfiguredLifecycle
          : runExperimentalGenerationPricedOwnedConfiguredLifecycle;
      const result = await lifecycle(
        database,
        child,
        scope,
        { tokensPerByte: 1, framingTokens: 100 },
        new AbortController().signal,
        async () => {},
        () => true,
      );
      expect(result.status).toBe(
        scenario === 'priced'
          ? 'stopped'
          : scenario === 'ownership'
            ? 'undrained'
            : scenario === 'legacy' || scenario === 'marker'
              ? 'uncertain'
              : 'error',
      );
      expect(releaseAfterDrain).toHaveBeenCalledTimes(scenario === 'priced' ? 1 : 0);
      expect(
        database.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
      ).toBe(scenario === 'priced' ? 'drained' : 'active');
      expect(
        database
          .prepare('SELECT count(*) FROM strict_v2_call_receipts WHERE generation = 2')
          .pluck()
          .get(),
      ).toBe(0);
    },
  );

  it('does not reserve when the handoff is already lost', async () => {
    const database = fixture();
    const owner = { pid: process.pid, processIdentity: 'owner-2', handshakeId: 'nonce-2' };
    const reserve = vi.fn();
    const onReserved = vi.fn(async () => {});
    const releaseAfterDrain = vi.fn();
    await expect(
      runExperimentalGenerationPricedOwnedConfiguredLifecycle(
        database,
        {
          rootId: 'root',
          generation: 2,
          owner,
          handoff: {
            evidence: { ...owner, rootId: 'root', generation: 2 },
            databaseIdentity: 'lost-handoff',
            assertHeld: () => {
              throw new Error('Lost ownership');
            },
            releaseAfterDrain,
          },
          reserve,
        },
        scope,
        { tokensPerByte: 1, framingTokens: 100 },
        new AbortController().signal,
        onReserved,
      ),
    ).rejects.toThrow('Lost ownership');
    expect(reserve).not.toHaveBeenCalled();
    expect(onReserved).not.toHaveBeenCalled();
    expect(releaseAfterDrain).not.toHaveBeenCalled();
    expect(
      database.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
    ).toBe('active');
  });

  it('rejects the initial generation before attempting reservation', async () => {
    const database = fixture();
    const owner = { pid: process.pid, processIdentity: 'owner', handshakeId: 'nonce' };
    const reserve = vi.fn();
    await expect(
      runExperimentalGenerationPricedOwnedConfiguredLifecycle(
        database,
        {
          rootId: 'root',
          generation: 1,
          owner,
          handoff: {
            evidence: { ...owner, rootId: 'root', generation: 1 },
            databaseIdentity: 'test',
            assertHeld: vi.fn(),
            releaseAfterDrain: vi.fn(),
          },
          reserve,
        },
        scope,
        { tokensPerByte: 1, framingTokens: 100 },
        new AbortController().signal,
      ),
    ).rejects.toThrow('subsequent generation');
    expect(reserve).not.toHaveBeenCalled();
  });
});
