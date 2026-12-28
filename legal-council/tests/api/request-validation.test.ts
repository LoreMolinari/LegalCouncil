/**
 * Request validation at the API boundary: a refused request answers 400 (or 404) and writes nothing.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { openTestDb, closeDb } from '../../src/db/index.js';
import { createApiServer, DEV_ALLOWED_ORIGINS, type ApiServer } from '../../src/api/server.js';
import { resetConfigValue } from '../../src/services/settings.js';

const TOKEN = 'c'.repeat(64);
const SAMPLE_TEXT =
  'Il contratto di locazione è stato firmato il 15/01/2024 tra le parti. Art. 1571 c.c.';

let base: string;
let server: ApiServer;
let db: ReturnType<typeof openTestDb>;

async function call(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { Authorization: `Bearer ${TOKEN}` };
  if (method !== 'GET') headers['Content-Type'] = 'application/json';
  const response = await fetch(`${base}/api/v1${path}`, {
    method,
    headers,
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : undefined };
}

async function finalizedCase(id: string, procedureType: 'civil' | 'penal', role: string) {
  const side = procedureType === 'civil' ? 'attore' : 'difesa';
  expect(
    (
      await call('POST', '/cases', {
        id,
        procedure_type: procedureType,
        role,
        proceeding_start_date: '2024-01-15',
      })
    ).status,
  ).toBe(201);
  const upload = await call('POST', `/cases/${id}/documents`, {
    filename: 'base.txt',
    side,
    classification: 'claim',
    content_base64: Buffer.from(SAMPLE_TEXT).toString('base64'),
  });
  expect(upload.status).toBe(201);
  expect((await call('POST', `/cases/${id}/dossier/draft`, { mode: 'local' })).status).toBe(200);
  expect((await call('POST', `/cases/${id}/dossier/finalize`)).status).toBe(200);
}

const runCount = async (caseId: string) =>
  (await call('GET', `/cases/${caseId}/runs`)).json.runs.length as number;

const validAxis = (kind: string) => ({
  kind,
  derived_value: 'measured',
  label: 'Measured',
  user_override: false,
  effective_value: 'measured',
  prompt_fragment: 'Il giudice è misurato.',
});

beforeAll(async () => {
  db = openTestDb();
  server = createApiServer({
    db,
    token: TOKEN,
    allowedOrigins: DEV_ALLOWED_ORIGINS,
    logger: () => {},
  });
  base = (await server.listen(0, '127.0.0.1')).url;
  await finalizedCase('civil-case', 'civil', 'attore');
});

afterEach(() => {
  for (const key of ['default_provider', 'default_model', 'cost_cap_multiplier'])
    resetConfigValue(db, key);
});

afterAll(async () => {
  await server.close();
  closeDb();
});

describe('run setup validation', () => {
  it('refuses axes that are not full Axis objects and stores no run', async () => {
    const before = await runCount('civil-case');
    for (const axes of [
      [null],
      [{ kind: 'judge' }],
      [{ ...validAxis('judge'), kind: 'weather' }],
      [{ ...validAxis('judge'), user_override: 'no' }],
      [{ ...validAxis('judge'), extra: 'x' }],
      [validAxis('judge'), validAxis('judge')],
      [{ ...validAxis('judge'), label: 'x'.repeat(201) }],
      [{ ...validAxis('judge'), prompt_fragment: 'x'.repeat(2_001) }],
    ]) {
      const res = await call('POST', '/cases/civil-case/runs', {
        procedure_id: 'civil_ordinary',
        n_runs: 1,
        axes,
      });
      expect(res.status, JSON.stringify(axes)).toBe(400);
    }
    expect(await runCount('civil-case')).toBe(before);
  });

  it('refuses a profile with unknown keys and stores no run', async () => {
    const before = await runCount('civil-case');
    const res = await call('POST', '/cases/civil-case/runs', {
      procedure_id: 'civil_ordinary',
      n_runs: 1,
      profile: { fidelity: 'full', colour: 'blue' },
    });
    expect(res.status).toBe(400);
    expect(res.json.error.message).toMatch(/colour/);
    expect(await runCount('civil-case')).toBe(before);
  });

  it('accepts well-formed axes and a known profile', async () => {
    const res = await call('POST', '/cases/civil-case/runs', {
      procedure_id: 'civil_ordinary',
      n_runs: 1,
      profile: { fidelity: 'compressed', length: 'concise' },
      axes: [
        { ...validAxis('judge'), label: 'x'.repeat(200) },
        { ...validAxis('opposing'), prompt_fragment: 'x'.repeat(2_000) },
        validAxis('procedural'),
      ],
    });
    expect(res.status).toBe(201);
  });

  it("refuses a procedure of another type than the case's at estimate and create", async () => {
    const before = await runCount('civil-case');
    const body = { procedure_id: 'penal_dibattimento', n_runs: 1 };
    const estimate = await call('POST', '/cases/civil-case/runs/estimate', body);
    expect(estimate.status).toBe(400);
    expect(estimate.json.error.message).toMatch(/civil/);
    expect((await call('POST', '/cases/civil-case/runs', body)).status).toBe(400);
    expect(await runCount('civil-case')).toBe(before);
  });

  it('suggests a positive cap for a zero-priced model and refuses a zero cap', async () => {
    await call('PUT', '/settings', {
      default_provider: 'litellm',
      default_model: 'ollama/qwen3:8b',
    });
    const estimate = await call('POST', '/cases/civil-case/runs/estimate', {
      procedure_id: 'civil_ordinary',
      n_runs: 1,
    });
    expect(estimate.status).toBe(200);
    expect(estimate.json.estimate.suggested_cap_usd).toBeGreaterThanOrEqual(0.01);
    const created = await call('POST', '/cases/civil-case/runs', {
      procedure_id: 'civil_ordinary',
      n_runs: 1,
    });
    expect(created.status).toBe(201);
    expect(created.json.run.cost_cap_usd).toBeGreaterThanOrEqual(0.01);
    const zero = await call('POST', '/cases/civil-case/runs', {
      procedure_id: 'civil_ordinary',
      n_runs: 1,
      cost_cap_usd: 0,
    });
    expect(zero.status).toBe(400);
  });

  it('refuses a cap below one per-call bound of the configured model with a 400', async () => {
    await call('PUT', '/settings', { default_provider: 'openai', default_model: 'gpt-6.1-sol' });
    const before = await runCount('civil-case');
    const res = await call('POST', '/cases/civil-case/runs', {
      procedure_id: 'civil_ordinary',
      n_runs: 1,
      cost_cap_usd: 1,
    });
    expect(res.status).toBe(400);
    expect(res.json.error.message).toMatch(/at least \d+\.\d{2} USD: one gpt-6\.1-sol call/);
    expect(await runCount('civil-case')).toBe(before);
  });
});

describe('case creation validation', () => {
  it('refuses a role of the other procedure type and stores no case', async () => {
    for (const [procedure_type, role] of [
      ['civil', 'difesa'],
      ['civil', 'pubblico_accusato'],
      ['penal', 'attore'],
      ['penal', 'resistente'],
    ]) {
      const id = `bad-role-${procedure_type}-${role}`;
      const res = await call('POST', '/cases', {
        id,
        procedure_type,
        role,
        proceeding_start_date: '2024-01-15',
      });
      expect(res.status, `${procedure_type}/${role}`).toBe(400);
      expect((await call('GET', `/cases/${id}`)).status).toBe(404);
    }
  });

  it('refuses a too-long name before creating the case', async () => {
    const res = await call('POST', '/cases', {
      id: 'long-name-case',
      name: 'n'.repeat(121),
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2024-01-15',
    });
    expect(res.status).toBe(400);
    expect((await call('GET', '/cases/long-name-case')).status).toBe(404);
    expect((await call('GET', '/cases/long-name-case/dossier')).status).toBe(404);
  });
});

describe('transcript paging validation', () => {
  it('refuses offsets and cursors that are not safe non-negative integers', async () => {
    const run = (await call('GET', '/cases/civil-case/runs')).json.runs[0];
    expect(run).toBeDefined();
    for (const query of ['offset=1e300', 'offset=-1', 'offset=1.5', 'after=1e300', 'after=-1']) {
      const res = await call('GET', `/runs/${run.id}/transcript?${query}`);
      expect(res.status, query).toBe(400);
      expect(res.json.error.code).toBe('validation_failed');
    }
    expect((await call('GET', `/runs/${run.id}/transcript?offset=0&limit=5`)).status).toBe(200);
  });

  it('refuses a limit that is not an integer from 1 to 1000', async () => {
    const run = (await call('GET', '/cases/civil-case/runs')).json.runs[0];
    for (const limit of ['0', '-1', '1001', '99999', '', ' ', 'abc', '2.5', '1e3', '0x10']) {
      for (const cursor of ['offset=0', 'after=0']) {
        const res = await call('GET', `/runs/${run.id}/transcript?${cursor}&limit=${limit}`);
        expect(res.status, `${cursor} limit=${limit}`).toBe(400);
        expect(res.json.error).toMatchObject({
          code: 'validation_failed',
          message: 'limit must be an integer from 1 to 1000',
        });
      }
    }
    for (const limit of ['1', '1000']) {
      const res = await call('GET', `/runs/${run.id}/transcript?limit=${limit}`);
      expect(res.status, limit).toBe(200);
      expect(res.json.limit).toBe(Number(limit));
    }
    expect((await call('GET', `/runs/${run.id}/transcript`)).json.limit).toBe(200);
  });
});

describe('upload filename', () => {
  it('keeps the extension of a long filename', async () => {
    await call('POST', '/cases', {
      id: 'upload-case',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2024-01-15',
    });
    const res = await call('POST', '/cases/upload-case/documents', {
      filename: `${'a'.repeat(200)}.txt`,
      side: 'attore',
      classification: 'claim',
      content_base64: Buffer.from(SAMPLE_TEXT).toString('base64'),
    });
    expect(res.status).toBe(201);
    expect(res.json.document.filename).toMatch(/^a+\.txt$/);
    expect(res.json.document.filename.length).toBeLessThanOrEqual(120);
  });
});

describe('settings validation', () => {
  it('refuses a cost cap multiplier that is not a plain decimal', async () => {
    for (const value of ['2 USD lol', '1e1', '0x2', '', '.']) {
      const res = await call('PUT', '/settings', { cost_cap_multiplier: value });
      expect(res.status, value).toBe(400);
    }
    expect((await call('PUT', '/settings', { cost_cap_multiplier: '2.5' })).status).toBe(200);
    expect((await call('PUT', '/settings', { cost_cap_multiplier: 3 })).status).toBe(200);
  });

  it('caps the length of default_model', async () => {
    const res = await call('PUT', '/settings', { default_model: 'm'.repeat(201) });
    expect(res.status).toBe(400);
    expect(res.json.error.message).toMatch(/200 characters/);
    expect((await call('PUT', '/settings', { default_model: 'm'.repeat(200) })).status).toBe(200);
  });

  it('accepts the mock default_provider', async () => {
    expect((await call('PUT', '/settings', { default_provider: 'mock' })).status).toBe(200);
  });
});
