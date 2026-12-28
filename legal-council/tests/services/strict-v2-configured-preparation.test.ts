import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setAppState } from '../../src/db/app-state.js';
import { closeDb, getRunById, openTestDb } from '../../src/db/index.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { getKeyStore, setKeyStore } from '../../src/engine/providers/keychain.js';
import { capabilityTable } from '../../src/engine/providers/models.js';
import { validateStrictV2Initial } from '../../src/engine/strict-v2-initial-validator.js';
import { storeProviderKey } from '../../src/services/credentials.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { createRunRecord } from '../../src/services/run-estimate.js';
import { setConfigValue } from '../../src/services/settings.js';
import {
  bootstrapStrictV2ConfiguredLaunch,
  prepareStrictV2ConfiguredLaunch,
} from '../../src/services/strict-v2-configured-preparation.js';
import { validateStrictProviderCredentialScope } from '../../src/services/strict-provider-credential-scope.js';
import * as workspace from '../../src/services/workspace.js';
import { createMemoryStore } from '../helpers/key-stores.js';

let db: Database.Database;
const registry = new LaunchRegistry();
const window = { validThrough: '2026-12-01', maxInputTokens: 300_000 };
const key = 'sk-private-preparation-test';
const originalKeyStore = getKeyStore();

beforeAll(async () => {
  db = openTestDb();
  prepareStrictV2Writer(db);
  workspace.createCaseRecord(db, {
    id: 'strict-configured-case',
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2024-01-15',
  });
  workspace.uploadDocument(db, 'strict-configured-case', {
    filename: 'atto.txt',
    data: Buffer.from('Il convenuto non ha pagato le fatture.'),
    side: 'attore',
    classification: 'claim',
  });
  await workspace.draftDossierLocally(db, 'strict-configured-case');
  workspace.finalizeCaseDossier(db, 'strict-configured-case');
});

afterEach(() => {
  setKeyStore(originalKeyStore);
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
afterAll(() => closeDb());

function configure(provider = 'openai', model = 'gpt-6-astra') {
  setConfigValue(db, 'default_provider', provider);
  setConfigValue(db, 'default_model', model);
  vi.stubEnv('OPENAI_API_KEY', key);
  vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-private-preparation-test');
  vi.setSystemTime(new Date('2026-11-14T12:00:00.000Z'));
}

function pending() {
  return createRunRecord(db, 'strict-configured-case', {
    procedureId: 'civil_ordinary',
    nRuns: 2,
    capUsd: 100,
  });
}

describe('strict configured launch preparation', () => {
  it('refuses direct launch when current catalog rates have no retained replay evidence', async () => {
    configure();
    const run = pending();
    const entry = capabilityTable.get('gpt-6-astra')!;
    const original = entry.pricing;
    try {
      entry.pricing = { schedules: [{ contextBands: [{ inputPerMTok: 1, outputPerMTok: 1 }] }] };
      await expect(prepareStrictV2ConfiguredLaunch(db, run.id, registry, window)).rejects.toThrow(
        /no retained catalog evidence/,
      );
      expect(getRunById(db, run.id)?.status).toBe('pending');
    } finally {
      entry.pricing = original;
    }
  });

  it('refuses proxy launch when current catalog rates have no retained replay evidence', async () => {
    configure('litellm', 'gpt-6-astra');
    setConfigValue(db, 'litellm_base_url', 'http://127.0.0.1:5671/v1');
    const run = pending();
    const entry = capabilityTable.get('gpt-6-astra')!;
    const original = entry.pricing;
    try {
      entry.pricing = { schedules: [{ contextBands: [{ inputPerMTok: 1, outputPerMTok: 1 }] }] };
      await expect(prepareStrictV2ConfiguredLaunch(db, run.id, registry, window)).rejects.toThrow(
        /no retained catalog evidence/,
      );
      expect(getRunById(db, run.id)?.status).toBe('pending');
    } finally {
      entry.pricing = original;
    }
  });

  it('refuses proxy reservation when catalog rates change after preparation', async () => {
    configure('litellm', 'gpt-6-astra');
    setConfigValue(db, 'litellm_base_url', 'http://127.0.0.1:5671/v1');
    const run = pending();
    const prepared = await prepareStrictV2ConfiguredLaunch(db, run.id, registry, window);
    const entry = capabilityTable.get('gpt-6-astra')!;
    const original = entry.pricing;
    try {
      entry.pricing = { schedules: [{ contextBands: [{ inputPerMTok: 1, outputPerMTok: 1 }] }] };
      expect(() =>
        bootstrapStrictV2ConfiguredLaunch(db, prepared, {
          pid: process.pid,
          processIdentity: 'diagnostic',
          handshakeId: 'diagnostic',
        }),
      ).toThrow();
      expect(getRunById(db, run.id)?.status).toBe('pending');
    } finally {
      entry.pricing = original;
    }
  });

  it('atomically reserves configured evidence and enforces the effective budget', async () => {
    configure();
    setConfigValue(db, 'global_budget_usd', '150');
    const run = pending();
    const prepared = await prepareStrictV2ConfiguredLaunch(db, run.id, registry, window);
    const owner = { pid: process.pid, processIdentity: 'diagnostic', handshakeId: 'diagnostic' };
    vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', '99');
    expect(() => bootstrapStrictV2ConfiguredLaunch(db, prepared, owner)).toThrow(/exceed.*budget/i);
    expect(getRunById(db, run.id)?.status).toBe('pending');
    vi.stubEnv('LC_CONFIG_GLOBAL_BUDGET_USD', '150');
    bootstrapStrictV2ConfiguredLaunch(db, prepared, owner);
    expect(getRunById(db, run.id)).toMatchObject({ status: 'running', cost_cap_usd: 100 });
    expect(
      db.prepare('SELECT count(*) FROM strict_v2_roots WHERE root_id = ?').pluck().get(run.id),
    ).toBe(1);
    db.prepare('UPDATE runs SET status = ? WHERE id = ? OR parent_run_id = ?').run(
      'errored',
      run.id,
      run.id,
    );
  });

  it('rejects a stored cap changed after preparation', async () => {
    configure();
    setConfigValue(db, 'global_budget_usd', '150');
    const run = pending();
    const prepared = await prepareStrictV2ConfiguredLaunch(db, run.id, registry, window);
    expect(prepared.expectedStoredCapUsd).toBe(100);
    db.prepare('UPDATE runs SET cost_cap_usd = ? WHERE id = ?').run(90, run.id);
    expect(() =>
      bootstrapStrictV2ConfiguredLaunch(db, prepared, {
        pid: process.pid,
        processIdentity: 'diagnostic',
        handshakeId: 'diagnostic',
      }),
    ).toThrow(/setup changed/);
    expect(getRunById(db, run.id)).toMatchObject({ status: 'pending', cost_cap_usd: 90 });
    expect(
      db.prepare('SELECT count(*) FROM runs WHERE parent_run_id = ?').pluck().get(run.id),
    ).toBe(0);
    for (const table of [
      'strict_v2_roots',
      'strict_v2_attempts',
      'strict_v2_checkpoints',
      'strict_v2_journal',
      'strict_v2_operation_receipts',
    ]) {
      expect(
        db.prepare(`SELECT count(*) FROM ${table} WHERE root_id = ?`).pluck().get(run.id),
      ).toBe(0);
    }
  });

  it('reserves an approved cap override while checking the original stored cap', async () => {
    configure();
    setConfigValue(db, 'global_budget_usd', '150');
    const run = pending();
    const prepared = await prepareStrictV2ConfiguredLaunch(db, run.id, registry, window, 75);
    expect(prepared.expectedStoredCapUsd).toBe(100);
    expect(prepared.snapshot.run.root.cost_cap_usd).toBe(75);
    bootstrapStrictV2ConfiguredLaunch(db, prepared, {
      pid: process.pid,
      processIdentity: 'diagnostic',
      handshakeId: 'diagnostic',
    });
    expect(getRunById(db, run.id)).toMatchObject({ status: 'running', cost_cap_usd: 75 });
    db.prepare('UPDATE runs SET status = ? WHERE id = ? OR parent_run_id = ?').run(
      'errored',
      run.id,
      run.id,
    );
  });

  it('rejects a cap override when the original stored cap changes', async () => {
    configure();
    setConfigValue(db, 'global_budget_usd', '150');
    const run = pending();
    const prepared = await prepareStrictV2ConfiguredLaunch(db, run.id, registry, window, 75);
    db.prepare('UPDATE runs SET cost_cap_usd = ? WHERE id = ?').run(90, run.id);
    expect(() =>
      bootstrapStrictV2ConfiguredLaunch(db, prepared, {
        pid: process.pid,
        processIdentity: 'diagnostic',
        handshakeId: 'diagnostic',
      }),
    ).toThrow(/setup changed/);
    expect(getRunById(db, run.id)).toMatchObject({ status: 'pending', cost_cap_usd: 90 });
  });

  it('excludes competing settings writes while revalidating and reserving', async () => {
    configure();
    setConfigValue(db, 'global_budget_usd', '150');
    const run = pending();
    const prepared = await prepareStrictV2ConfiguredLaunch(db, run.id, registry, window);
    const directory = mkdtempSync(join(tmpdir(), 'strict-configured-lock-'));
    const path = join(directory, 'test.sqlite');
    await db.backup(path);
    const connection = new Database(path);
    const competing = new Database(path, { timeout: 0 });
    try {
      prepareStrictV2Writer(connection);
      let blocked = false;
      const original = Date.prototype.toISOString;
      const clock = vi.spyOn(Date.prototype, 'toISOString');
      clock.mockImplementation(function (this: Date) {
        if (connection.inTransaction && !blocked) {
          expect(() => setConfigValue(competing, 'default_model', 'other-model')).toThrow(/locked/);
          blocked = true;
        }
        return original.call(this);
      });
      bootstrapStrictV2ConfiguredLaunch(connection, prepared, {
        pid: process.pid,
        processIdentity: 'diagnostic',
        handshakeId: 'diagnostic',
      });
      expect(blocked).toBe(true);
      setConfigValue(competing, 'default_model', 'other-model');
      const bytes = connection
        .prepare('SELECT snapshot_bytes FROM strict_v2_roots WHERE root_id = ?')
        .pluck()
        .get(run.id) as Buffer;
      expect(JSON.parse(bytes.toString()).run.provider.model).toBe('gpt-6-astra');
    } finally {
      vi.restoreAllMocks();
      competing.close();
      connection.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([1, 2])('rolls back when ownership is lost at transaction check %i', async (failAt) => {
    configure();
    setConfigValue(db, 'global_budget_usd', '150');
    const run = pending();
    const prepared = await prepareStrictV2ConfiguredLaunch(db, run.id, registry, window);
    let checks = 0;
    expect(() =>
      bootstrapStrictV2ConfiguredLaunch(
        db,
        prepared,
        { pid: process.pid, processIdentity: 'diagnostic', handshakeId: 'diagnostic' },
        () => {
          expect(db.inTransaction).toBe(true);
          if (++checks === failAt) throw new Error('ownership lost');
        },
      ),
    ).toThrow('ownership lost');
    expect(checks).toBe(failAt);
    expect(getRunById(db, run.id)?.status).toBe('pending');
    expect(
      db.prepare('SELECT count(*) FROM strict_v2_roots WHERE root_id = ?').pluck().get(run.id),
    ).toBe(0);
    expect(
      db.prepare('SELECT count(*) FROM runs WHERE parent_run_id = ?').pluck().get(run.id),
    ).toBe(0);
  });

  it.each([
    'provider',
    'model',
    'key',
    'missing key',
    'provider fields',
    'policy',
    'expired',
  ] as const)('rejects stale or altered %s without any reservation or evidence', async (change) => {
    configure();
    setConfigValue(db, 'global_budget_usd', '150');
    const run = pending();
    const prepared = structuredClone(
      await prepareStrictV2ConfiguredLaunch(db, run.id, registry, window),
    );
    if (change === 'provider') setConfigValue(db, 'default_provider', 'anthropic');
    if (change === 'model') setConfigValue(db, 'default_model', 'other-model');
    if (change === 'key') vi.stubEnv('OPENAI_API_KEY', 'different-key');
    if (change === 'missing key') vi.stubEnv('OPENAI_API_KEY', '');
    if (change === 'provider fields') prepared.snapshot.run.provider.timeoutMs++;
    if (change === 'policy')
      prepared.pricingPolicy = {
        ...prepared.pricingPolicy,
        maxInputTokens: prepared.pricingPolicy.maxInputTokens - 1,
      };
    if (change === 'expired') vi.setSystemTime(new Date('2026-12-02T12:00:00.000Z'));
    expect(() =>
      bootstrapStrictV2ConfiguredLaunch(db, prepared, {
        pid: process.pid,
        processIdentity: 'diagnostic',
        handshakeId: 'diagnostic',
      }),
    ).toThrow();
    expect(getRunById(db, run.id)?.status).toBe('pending');
    expect(
      db.prepare('SELECT count(*) FROM runs WHERE parent_run_id = ?').pluck().get(run.id),
    ).toBe(0);
    expect(
      db.prepare('SELECT count(*) FROM strict_v2_roots WHERE root_id = ?').pluck().get(run.id),
    ).toBe(0);
  });

  it.each([
    ['openai', 'gpt-6-astra', 'https://api.openai.com/v1', key, 50, 75],
    [
      'anthropic',
      'claude-opus-5-5',
      'https://api.anthropic.com/v1',
      'sk-ant-private-preparation-test',
      8,
      20,
    ],
  ] as const)(
    'prepares detached, immutable %s evidence from validated settings',
    async (providerName, model, baseUrl, apiKey, inputRate, outputRate) => {
      configure(providerName, model);
      const run = pending();
      const prepared = await prepareStrictV2ConfiguredLaunch(db, run.id, registry, window);
      const provider = prepared.snapshot.run.provider;
      expect(validateStrictV2Initial(prepared.snapshot, prepared.checkpoints)).toBe(true);
      expect(provider).toMatchObject({
        provider: providerName,
        model,
        baseUrl,
        stream: false,
        streamUsage: false,
        maxTokensField: providerName === 'openai' ? 'max_completion_tokens' : 'max_tokens',
      });
      expect(
        validateStrictProviderCredentialScope(provider.credentialScope, {
          provider: providerName,
          baseUrl,
          apiKey,
        }),
      ).toBe(true);
      expect(prepared.snapshot.pricing).toEqual({
        version: 'token-v1',
        inputUsdPerMillion: inputRate,
        outputUsdPerMillion: outputRate,
        policy: prepared.pricingPolicy,
      });
      expect(prepared.snapshot.run.pricing).toEqual(prepared.snapshot.pricing);
      for (const mutate of [
        (copy: typeof prepared) => {
          copy.snapshot.pricing.policy!.inputUsdPerMillion = 0;
          copy.snapshot.run.pricing = structuredClone(copy.snapshot.pricing);
        },
        (copy: typeof prepared) => {
          copy.snapshot.run.provider.model = 'another-model';
        },
        (copy: typeof prepared) => {
          copy.snapshot.run.provider.maxTokens++;
        },
        (copy: typeof prepared) => {
          copy.snapshot.run.root.started_at = null;
        },
      ]) {
        const altered = structuredClone(prepared);
        mutate(altered);
        expect(() => validateStrictV2Initial(altered.snapshot, altered.checkpoints)).toThrow();
      }
      expect(prepared.pricingPolicy).toMatchObject({
        provider: providerName,
        model,
        validFrom: '2026-11-14',
        validThrough: window.validThrough,
        maxInputTokens: window.maxInputTokens,
        maxOutputTokens: provider.maxTokens,
      });
      expect(JSON.stringify(prepared)).not.toContain(apiKey);
      expect(Object.isFrozen(prepared.snapshot.run.provider)).toBe(true);
      expect(Object.isFrozen(prepared.snapshot.run.children[0]?.profile)).toBe(true);
      expect(prepared.pricingPolicy.version).toBe('catalog-bound-v1');
      if (prepared.pricingPolicy.version === 'catalog-bound-v1')
        expect(Object.isFrozen(prepared.pricingPolicy.sourceUrls)).toBe(true);
      expect(Object.isFrozen(prepared.snapshot.pricing.policy)).toBe(true);
      expect(() => {
        provider.model = 'changed';
      }).toThrow();
      setConfigValue(db, 'default_model', 'another-model');
      vi.stubEnv(providerName === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY', 'other-key');
      expect(provider.model).toBe(model);
      expect(
        validateStrictProviderCredentialScope(provider.credentialScope, {
          provider: providerName,
          baseUrl,
          apiKey: 'other-key',
        }),
      ).toBe(false);
      expect(getRunById(db, run.id)?.status).toBe('pending');
      expect(
        db.prepare('SELECT count(*) FROM runs WHERE parent_run_id = ?').pluck().get(run.id),
      ).toBe(0);
      expect(
        db.prepare('SELECT count(*) FROM strict_v2_roots WHERE root_id = ?').pluck().get(run.id),
      ).toBe(0);
    },
  );

  it.each([
    ['mock', 'mock', window],
    ['openai', 'unknown-model', window],
    ['openai', 'anthropic/claude-opus-5-5', window],
    ['anthropic', 'gpt-6-astra', window],
    ['openai', 'gpt-6-astra', { ...window, validThrough: '2027-02-01' }],
    ['openai', 'gpt-6-astra', { ...window, maxInputTokens: 0 }],
  ])(
    'refuses unsupported or unbounded provider/pricing %s %s',
    async (provider, model, pricing) => {
      configure(provider, model);
      const run = pending();
      await expect(
        prepareStrictV2ConfiguredLaunch(db, run.id, registry, pricing),
      ).rejects.toThrow();
      expect(getRunById(db, run.id)?.status).toBe('pending');
    },
  );

  it.each([undefined, 'proxy-secret'])(
    'freezes a LiteLLM estimate and optional credential scope',
    async (apiKey) => {
      configure('litellm', 'proxy-alias');
      setConfigValue(db, 'litellm_base_url', 'http://127.0.0.1:5671/v1');
      vi.stubEnv('LITELLM_API_KEY', apiKey ?? '');
      const run = pending();
      const prepared = await prepareStrictV2ConfiguredLaunch(db, run.id, registry, window);
      const provider = prepared.snapshot.run.provider;
      expect(validateStrictV2Initial(prepared.snapshot, prepared.checkpoints)).toBe(true);
      expect(provider).toMatchObject({
        provider: 'litellm',
        model: 'proxy-alias',
        baseUrl: 'http://127.0.0.1:5671/v1',
        maxTokensField: 'max_tokens',
        stream: false,
      });
      expect(prepared.pricingPolicy).toMatchObject({
        version: 'proxy-estimate-v1',
        provider: 'litellm',
        model: 'proxy-alias',
        validFrom: '2026-11-14',
        maxInputTokens: window.maxInputTokens,
      });
      expect(
        validateStrictProviderCredentialScope(provider.credentialScope, {
          provider: 'litellm',
          baseUrl: provider.baseUrl,
          apiKey,
        }),
      ).toBe(true);
      expect(JSON.stringify(prepared)).not.toContain('proxy-secret');
      expect(Object.isFrozen(prepared.pricingPolicy)).toBe(true);
      setConfigValue(db, 'global_budget_usd', '10000');
      bootstrapStrictV2ConfiguredLaunch(db, prepared, {
        pid: process.pid,
        processIdentity: 'proxy-test',
        handshakeId: 'proxy-test',
      });
      expect(getRunById(db, run.id)?.status).toBe('running');
    },
  );

  it.each(['url', 'key', 'model', 'policy', 'rates'] as const)(
    'rejects changed LiteLLM %s before reservation',
    async (change) => {
      configure('litellm', 'proxy-alias');
      setConfigValue(db, 'litellm_base_url', 'http://127.0.0.1:5671/v1');
      setConfigValue(db, 'global_budget_usd', '10000');
      vi.stubEnv('LITELLM_API_KEY', 'proxy-secret');
      const run = pending();
      const prepared = structuredClone(
        await prepareStrictV2ConfiguredLaunch(db, run.id, registry, window),
      );
      if (change === 'url') setConfigValue(db, 'litellm_base_url', 'http://127.0.0.1:5672/v1');
      if (change === 'key') vi.stubEnv('LITELLM_API_KEY', 'different-secret');
      if (change === 'model') setConfigValue(db, 'default_model', 'other-alias');
      if (change === 'policy')
        prepared.pricingPolicy = { ...prepared.pricingPolicy, maxInputTokens: 1 };
      if (change === 'rates') prepared.snapshot.pricing.inputUsdPerMillion = 0;
      expect(() =>
        bootstrapStrictV2ConfiguredLaunch(db, prepared, {
          pid: process.pid,
          processIdentity: 'proxy-test',
          handshakeId: 'proxy-test',
        }),
      ).toThrow();
      expect(getRunById(db, run.id)?.status).toBe('pending');
      expect(
        db.prepare('SELECT count(*) FROM strict_v2_roots WHERE root_id = ?').pluck().get(run.id),
      ).toBe(0);
    },
  );

  it('refuses a LiteLLM mock model configured after the run was created', async () => {
    configure('litellm', 'gpt-6-astra');
    setConfigValue(db, 'litellm_base_url', 'http://127.0.0.1:5671/v1');
    const run = pending();
    setConfigValue(db, 'default_model', 'openai/mock');
    await expect(prepareStrictV2ConfiguredLaunch(db, run.id, registry, window)).rejects.toThrow(
      /LiteLLM model .*mock/,
    );
    expect(getRunById(db, run.id)?.status).toBe('pending');
  });

  it('rejects an unsafe LiteLLM endpoint without reserving', async () => {
    configure('litellm', 'proxy-alias');
    // Settings now refuse plain http to a remote host; store it directly as an older writer could.
    setAppState(db, 'config.litellm_base_url', 'http://example.com/v1');
    vi.stubEnv('LITELLM_API_KEY', '');
    const run = pending();
    await expect(prepareStrictV2ConfiguredLaunch(db, run.id, registry, window)).rejects.toThrow();
    expect(getRunById(db, run.id)?.status).toBe('pending');
  });

  it('refuses a proxy key a run cannot send, before any budget is reserved', async () => {
    configure('litellm', 'gpt-6-astra');
    setConfigValue(db, 'litellm_base_url', 'http://127.0.0.1:5671/v1');
    vi.stubEnv('LITELLM_API_KEY', 'proxy!SecretTail12345');
    const run = pending();
    const failure = await prepareStrictV2ConfiguredLaunch(db, run.id, registry, window).catch(
      (err: unknown) => err,
    );
    expect(failure).toMatchObject({
      code: 'precondition',
      message: expect.stringMatching(/litellm credential cannot be used for a run/),
    });
    expect(String((failure as Error).message)).not.toContain('SecretTail');
    expect(getRunById(db, run.id)?.status).toBe('pending');
  });

  it('refuses invalid direct credentials without exposing them', async () => {
    configure();
    vi.stubEnv('OPENAI_API_KEY', '   ');
    const run = pending();
    await expect(prepareStrictV2ConfiguredLaunch(db, run.id, registry, window)).rejects.toThrow(
      /OPENAI_API_KEY is not usable/,
    );
    expect(getRunById(db, run.id)?.status).toBe('pending');
  });

  it('refuses provider settings changed during asynchronous credential priming', async () => {
    configure();
    const run = pending();
    const memory = createMemoryStore();
    setKeyStore(memory);
    await storeProviderKey(db, 'openai', key);
    vi.stubEnv('OPENAI_API_KEY', '');
    setKeyStore({
      ...memory,
      get: async (provider) => {
        setConfigValue(db, 'default_model', 'claude-opus-5-5');
        return memory.get(provider);
      },
    });
    await expect(prepareStrictV2ConfiguredLaunch(db, run.id, registry, window)).rejects.toThrow(
      /configuration changed/,
    );
    expect(getRunById(db, run.id)?.status).toBe('pending');
  });
});
