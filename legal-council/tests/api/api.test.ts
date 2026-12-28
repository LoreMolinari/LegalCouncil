import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { openTestDb, closeDb, getCaseById } from '../../src/db/index.js';
import { applyMigrations } from '../../src/db/migrations.js';
import { createApiServer, DEV_ALLOWED_ORIGINS, type ApiServer } from '../../src/api/server.js';
import { MAX_RAW_BODY_BYTES } from '../../src/api/routes.js';
import { createCaseRecord, listCaseRecords, uploadDocument } from '../../src/services/workspace.js';
import { ServiceError } from '../../src/services/errors.js';
import * as exitWorker from '../../src/services/strict-v2-exit.js';
import { resetConfigValue } from '../../src/services/settings.js';
import { seedRun, ruling } from '../core/insights/fixtures.js';
import { zipSync } from 'fflate';
import { documentXml } from '../core/extractor/docx-style-fixtures.js';
import { pdfWithPages } from '../core/extractor/pdf-fixtures.js';

const TOKEN = 'a'.repeat(64);
const ALLOWED_ORIGIN = 'http://localhost:5173';

let base: string;
let server: ApiServer;
let db: ReturnType<typeof openTestDb>;

function url(path: string) {
  return `${base}/api/v1${path}`;
}

async function call(
  method: string,
  path: string,
  options: {
    body?: unknown;
    token?: string | null;
    headers?: Record<string, string>;
    raw?: string | Buffer;
  } = {},
): Promise<{ status: number; json: any; text: string; headers: Headers }> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token !== null) headers.Authorization = `Bearer ${options.token ?? TOKEN}`;
  let payload: string | Buffer | undefined = options.raw;
  if (options.body !== undefined) payload = JSON.stringify(options.body);
  // Clients send JSON on every state-changing request, even without a body.
  if (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE')
    headers['Content-Type'] ??= 'application/json';
  const response = await fetch(url(path), { method, headers, body: payload });
  const text = await response.text();
  let json: any;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: response.status, json, text, headers: response.headers };
}

/**
 * A raw `node:http` request, for cases `fetch` cannot express (an arbitrary Host header) or
 * where an oversized body may end the connection early. Resolves with whatever response
 * arrived, so a mid-transfer reset still surfaces the status the server sent.
 */
function plainRequest(options: {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  host?: string;
}): Promise<{ status: number; json: any; text: string }> {
  const port = new URL(base).port;
  return new Promise((resolve, reject) => {
    let settled = false;
    let status = 0;
    let text = '';
    const finish = () => {
      if (settled) return;
      settled = true;
      let json: any;
      try {
        json = text ? JSON.parse(text) : undefined;
      } catch {
        json = undefined;
      }
      resolve({ status, json, text });
    };
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: `/api/v1${options.path}`,
        method: options.method,
        headers: { ...(options.headers ?? {}), ...(options.host ? { Host: options.host } : {}) },
      },
      (res) => {
        status = res.statusCode ?? 0;
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (text += chunk));
        res.on('end', finish);
        res.on('error', finish); // an early reset keeps the status and body received so far
        res.on('close', finish);
      },
    );
    req.on('error', (err) => {
      if (status === 0) reject(err);
      else finish();
    });
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

const SAMPLE_TEXT =
  'Il contratto di locazione è stato firmato il 15/01/2024 tra le parti. Art. 1571 c.c.';

beforeAll(async () => {
  db = openTestDb();
  server = createApiServer({
    db,
    token: TOKEN,
    allowedOrigins: DEV_ALLOWED_ORIGINS,
    logger: () => {},
  });
  const address = await server.listen(0, '127.0.0.1');
  base = address.url;
});

afterAll(async () => {
  await server.close();
  closeDb();
});

describe('authentication and transport guards', () => {
  it('serves /health without a token and reveals no secrets', async () => {
    const res = await call('GET', '/health', { token: null });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ status: 'ok', api_version: 'v1' });
    expect(res.text).not.toMatch(/sk-|api[_-]?key/i);
  });

  it('rejects protected routes without a token', async () => {
    const res = await call('GET', '/cases', { token: null });
    expect(res.status).toBe(401);
    expect(res.json.error.code).toBe('unauthorized');
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
  });

  it('rejects a wrong token', async () => {
    const res = await call('GET', '/cases', { token: 'b'.repeat(64) });
    expect(res.status).toBe(401);
  });

  it('rejects a Host header that is not the loopback address (DNS rebinding)', async () => {
    const port = new URL(base).port;
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/api/v1/health',
          headers: { Host: `evil.example:${port}` },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(403);
  });

  it('rejects a browser origin that is not allowed', async () => {
    const res = await call('GET', '/health', {
      token: null,
      headers: { Origin: 'https://attacker.example' },
    });
    expect(res.status).toBe(403);
    expect(res.json.error.code).toBe('forbidden_origin');
  });

  it('answers preflight and echoes an allowed origin', async () => {
    const res = await call('GET', '/cases', { headers: { Origin: ALLOWED_ORIGIN } });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);
  });

  it('keeps allowed-origin CORS headers on handler errors', async () => {
    const res = await call('GET', '/cases/no-such-case/dossier', {
      headers: { Origin: ALLOWED_ORIGIN },
    });
    expect(res.status).toBe(404);
    expect(res.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);
    expect(res.json.error.code).toBe('not_found');
  });

  it('refuses state-changing requests that are not JSON', async () => {
    const res = await call('POST', '/cases', {
      raw: 'procedure_type=civil',
      headers: { 'Content-Type': 'text/plain' },
    });
    expect(res.status).toBe(415);
  });

  it('returns 404 for unknown routes and 405 for the wrong method', async () => {
    expect((await call('GET', '/nope')).status).toBe(404);
    const wrongMethod = await call('DELETE', '/health');
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('allow')).toBe('GET');
  });

  it('refuses to bind a non-loopback address', async () => {
    const other = createApiServer({ db, token: TOKEN, logger: () => {} });
    await expect(other.listen(0, '0.0.0.0')).rejects.toThrow(/loopback/);
  });
});

describe('cases', () => {
  it('creates and lists cases; the same database answers the service layer', async () => {
    const created = await call('POST', '/cases', {
      body: {
        id: 'api-case-1',
        procedure_type: 'civil',
        role: 'attore',
        proceeding_start_date: '2024-01-15',
      },
    });
    expect(created.status).toBe(201);
    expect(created.json.case.id).toBe('api-case-1');

    const listed = await call('GET', '/cases');
    expect(listed.json.cases.map((c: { id: string }) => c.id)).toContain('api-case-1');
    expect(getCaseById(db, 'api-case-1')?.role).toBe('attore');
  });

  it('answers 400 for a path parameter with malformed percent-encoding', async () => {
    const res = await call('GET', '/cases/%E0%A4');
    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe('validation_failed');
  });

  it('is visible to the service layer when created through the service', async () => {
    createCaseRecord(db, {
      id: 'service-case-1',
      procedure_type: 'penal',
      role: 'pubblico_accusato',
      proceeding_start_date: '2024-02-01',
    });
    const res = await call('GET', '/cases/service-case-1');
    expect(res.status).toBe(200);
    expect(res.json.case.procedure_type).toBe('penal');
    expect(listCaseRecords(db).some((c) => c.id === 'service-case-1')).toBe(true);
  });

  it('returns validation errors with a stable shape', async () => {
    const res = await call('POST', '/cases', {
      body: {
        procedure_type: 'administrative',
        role: 'attore',
        proceeding_start_date: '2024-01-15',
      },
    });
    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe('validation_failed');
    expect(res.json.error.message).toMatch(/procedure type/i);
  });

  it('returns 404 for a missing case', async () => {
    const res = await call('GET', '/cases/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.json.error.code).toBe('not_found');
  });

  it('rejects malformed JSON', async () => {
    const res = await call('POST', '/cases', {
      raw: '{"id":',
      headers: { 'Content-Type': 'application/json' },
    });
    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe('invalid_json');
  });
});

describe('documents', () => {
  const caseId = 'api-doc-case';

  beforeAll(() => {
    createCaseRecord(db, {
      id: caseId,
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2024-01-15',
    });
  });

  it('stores a managed copy and never returns a filesystem path', async () => {
    const res = await call('POST', `/cases/${caseId}/documents`, {
      body: {
        filename: '../../etc/contratto.txt',
        side: 'attore',
        classification: 'claim',
        content_base64: Buffer.from(SAMPLE_TEXT).toString('base64'),
      },
    });
    expect(res.status).toBe(201);
    expect(res.json.document.filename).toBe('contratto.txt');
    expect(res.text).not.toContain('file_path');

    const stored = db
      .prepare('SELECT file_path FROM documents WHERE id = ?')
      .get(res.json.document.id) as { file_path: string };
    expect(res.text).not.toContain(stored.file_path);
    expect(stored.file_path).toContain('.legal-council');
    expect(existsSync(stored.file_path)).toBe(true);
  });

  it('rejects an unsupported extension', async () => {
    const res = await call('POST', `/cases/${caseId}/documents`, {
      body: {
        filename: 'malware.exe',
        side: 'attore',
        classification: 'other',
        content_base64: Buffer.from('x').toString('base64'),
      },
    });
    expect(res.status).toBe(400);
    expect(res.json.error.message).toMatch(/unsupported file type/i);
  });

  it('rejects content that does not match its extension', async () => {
    const res = await call('POST', `/cases/${caseId}/documents`, {
      body: {
        filename: 'fake.pdf',
        side: 'attore',
        classification: 'other',
        content_base64: Buffer.from(SAMPLE_TEXT).toString('base64'),
      },
    });
    expect(res.status).toBe(400);
    expect(res.json.error.message).toMatch(/does not match/i);
  });

  it('deletes a document and its file', async () => {
    const created = await call('POST', `/cases/${caseId}/documents`, {
      body: {
        filename: 'delete-me.md',
        side: 'convenuto',
        classification: 'claim',
        content_base64: Buffer.from(SAMPLE_TEXT).toString('base64'),
      },
    });
    const path = (
      db.prepare('SELECT file_path FROM documents WHERE id = ?').get(created.json.document.id) as {
        file_path: string;
      }
    ).file_path;
    const res = await call('DELETE', `/cases/${caseId}/documents/${created.json.document.id}`);
    expect(res.status).toBe(204);
    expect(existsSync(path)).toBe(false);
  });
});

describe('dossier', () => {
  const caseId = 'api-dossier-case';

  beforeAll(async () => {
    createCaseRecord(db, {
      id: caseId,
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2024-01-15',
    });
    const bytes = Buffer.from(SAMPLE_TEXT).toString('base64');
    await call('POST', `/cases/${caseId}/documents`, {
      body: {
        filename: 'atto.txt',
        side: 'attore',
        classification: 'claim',
        content_base64: bytes,
      },
    });
  });

  it('refuses to finalize an empty dossier', async () => {
    const res = await call('POST', `/cases/${caseId}/dossier/finalize`);
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe('precondition_failed');
  });

  it('refuses AI drafting without the provider disclosure', async () => {
    const res = await call('POST', `/cases/${caseId}/dossier/draft`, { body: { mode: 'ai' } });
    expect(res.status).toBe(428);
    expect(res.json.error.code).toBe('confirmation_required');
  });

  it('drafts locally from the uploaded text, then edits, finalizes and reopens', async () => {
    const draft = await call('POST', `/cases/${caseId}/dossier/draft`, { body: { mode: 'local' } });
    expect(draft.status).toBe(200);
    expect(draft.json.dossier.facts).toContain('15/01/2024');
    expect(draft.json.dossier.facts).toContain('## [attore / claim] atto.txt');

    const edited = await call('PUT', `/cases/${caseId}/dossier`, {
      body: { issues: 'Inadempimento' },
    });
    expect(edited.json.dossier.issues).toBe('Inadempimento');

    const finalized = await call('POST', `/cases/${caseId}/dossier/finalize`);
    expect(finalized.json.dossier.finalized).toBe(true);

    const blocked = await call('PUT', `/cases/${caseId}/dossier`, { body: { facts: 'changed' } });
    expect(blocked.status).toBe(409);

    const reopened = await call('POST', `/cases/${caseId}/dossier/reopen`);
    expect(reopened.json.dossier.finalized).toBe(false);
  });
});

describe('settings', () => {
  it('stores non-secret settings and reports provider key presence only', async () => {
    const put = await call('PUT', '/settings', { body: { cost_cap_multiplier: '2' } });
    expect(put.status).toBe(200);

    const res = await call('GET', '/settings');
    expect(res.json.config.cost_cap_multiplier).toBe('2');
    expect(res.json.config_sources.cost_cap_multiplier).toBe('stored');
    const providers = res.json.providers as Array<Record<string, unknown>>;
    expect(providers.every((p) => typeof p.key_configured === 'boolean')).toBe(true);
    expect(JSON.stringify(providers)).not.toMatch(/key_hash|secret|sk-/);
  });

  it('rejects an invalid value without changing the stored one', async () => {
    const res = await call('PUT', '/settings', { body: { cost_cap_multiplier: '11' } });
    expect(res.status).toBe(400);
    const current = await call('GET', '/settings');
    expect(current.json.config.cost_cap_multiplier).toBe('2');
  });
});

describe('runs', () => {
  const caseId = 'api-run-case';

  beforeAll(async () => {
    createCaseRecord(db, {
      id: caseId,
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2024-01-15',
    });
    await call('POST', `/cases/${caseId}/documents`, {
      body: {
        filename: 'base.txt',
        side: 'attore',
        classification: 'claim',
        content_base64: Buffer.from(SAMPLE_TEXT).toString('base64'),
      },
    });
  });

  it('refuses to create a run before the dossier is finalized', async () => {
    const res = await call('POST', `/cases/${caseId}/runs`, {
      body: { procedure_id: 'civil_ordinary', n_runs: 1 },
    });
    expect(res.status).toBe(409);
    expect(res.json.error.message).toMatch(/finalized/);
  });

  it('estimates and creates a run once the dossier is finalized', async () => {
    await call('POST', `/cases/${caseId}/dossier/draft`, { body: { mode: 'local' } });
    await call('POST', `/cases/${caseId}/dossier/finalize`);

    const estimate = await call('POST', `/cases/${caseId}/runs/estimate`, {
      body: { procedure_id: 'civil_ordinary', n_runs: 2 },
    });
    expect(estimate.status).toBe(200);
    expect(estimate.json.estimate.n_runs).toBe(2);

    const created = await call('POST', `/cases/${caseId}/runs`, {
      body: { procedure_id: 'civil_ordinary', n_runs: 2 },
    });
    expect(created.status).toBe(201);
    expect(created.json.run.status).toBe('pending');
    expect(created.json.run.cost_cap_usd).toBeGreaterThan(0);
  });

  it('prices the saved pending setup rather than the default profile', async () => {
    await call('POST', `/cases/${caseId}/dossier/draft`, { body: { mode: 'local' } });
    await call('POST', `/cases/${caseId}/dossier/finalize`);
    const body = { procedure_id: 'civil_ordinary', n_runs: 2, profile: { length: 'detailed' } };
    const created = await call('POST', `/cases/${caseId}/runs`, { body });
    expect(created.status).toBe(201);
    const expected = await call('POST', `/cases/${caseId}/runs/estimate`, { body });
    const standard = await call('POST', `/cases/${caseId}/runs/estimate`, {
      body: { procedure_id: body.procedure_id, n_runs: body.n_runs },
    });
    expect(expected.json.estimate.cost_estimate_usd).not.toBe(
      standard.json.estimate.cost_estimate_usd,
    );
    const saved = await call('GET', `/runs/${created.json.run.id}/estimate`);
    expect(saved.status).toBe(200);
    expect(saved.json.estimate).toEqual(expected.json.estimate);
    expect((await call('GET', '/runs/missing-pending/estimate')).status).toBe(404);
    await call('POST', `/cases/${caseId}/dossier/reopen`);
    expect((await call('GET', `/runs/${created.json.run.id}/estimate`)).status).toBe(409);
    await call('POST', `/cases/${caseId}/dossier/finalize`);
  });

  it('estimates a banded direct model at the rates its run records', async () => {
    const { estimateCost } = await import('../../src/engine/cost-estimation.js');
    const { findProcedure } = await import('../../src/services/run-setup.js');
    const { getDossierByCaseId } = await import('../../src/db/dossier.js');
    const { DEFAULT_PROFILE } = await import('../../src/run-defaults.js');
    const { runOutputTokens } = await import('../../src/services/run-providers.js');
    const { setConfigValue } = await import('../../src/services/settings.js');
    await call('POST', `/cases/${caseId}/dossier/draft`, { body: { mode: 'local' } });
    await call('POST', `/cases/${caseId}/dossier/finalize`);
    const model = 'gpt-6.1-sol';
    setConfigValue(db, 'default_provider', 'openai');
    setConfigValue(db, 'default_model', model);
    vi.setSystemTime(new Date('2026-11-06T12:00:00Z'));
    try {
      const raw = estimateCost({
        procedure: findProcedure('civil_ordinary'),
        profile: DEFAULT_PROFILE,
        dossier: getDossierByCaseId(db, caseId)!,
        axes: [],
        n_runs: 1,
        maxOutputTokens: runOutputTokens(model),
        modelId: model,
      });
      const response = await call('POST', `/cases/${caseId}/runs/estimate`, {
        body: { procedure_id: 'civil_ordinary', n_runs: 1, axes: [] },
      });
      expect(response.status).toBe(200);
      const usd = (raw.input_tokens * 10 + raw.output_tokens * 15) / 1_000_000;
      expect(response.json.estimate.cost_estimate_usd).toBe(Math.round(usd * 100) / 100);
    } finally {
      vi.useRealTimers();
      setConfigValue(db, 'default_model', '');
    }
  });

  it('rejects an unknown procedure and out-of-range run counts', async () => {
    const badProcedure = await call('POST', `/cases/${caseId}/runs`, {
      body: { procedure_id: 'nope', n_runs: 1 },
    });
    expect(badProcedure.status).toBe(400);
    const badCount = await call('POST', `/cases/${caseId}/runs`, {
      body: { procedure_id: 'civil_ordinary', n_runs: 99 },
    });
    expect(badCount.status).toBe(400);
  });

  it('requires explicit cost confirmation to launch', async () => {
    const run = (await call('GET', `/cases/${caseId}/runs`)).json.runs[0];
    const res = await call('POST', `/runs/${run.id}/launch`, {
      body: {
        expected_provider: 'openai',
        expected_model: '',
        expected_base_url: 'https://api.openai.com/v1',
      },
    });
    expect(res.status).toBe(428);
    expect(res.json.error.code).toBe('confirmation_required');
  });

  it('reports a missing model, then a missing provider key, as a precondition, not a crash', async () => {
    const savedOpenAI = process.env.OPENAI_API_KEY;
    const savedAnthropic = process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      const run = (await call('GET', `/cases/${caseId}/runs`)).json.runs[0];
      const destination = {
        confirm_cost: true,
        expected_provider: 'openai',
        expected_base_url: 'https://api.openai.com/v1',
      };
      const noModel = await call('POST', `/runs/${run.id}/launch`, {
        body: { ...destination, expected_model: '' },
      });
      expect(noModel.status).toBe(409);
      expect(noModel.json.error.code).toBe('precondition_failed');
      expect(noModel.json.error.message).toMatch(/No model is selected/);

      expect(
        (
          await call('PUT', '/settings', {
            body: { default_provider: 'openai', default_model: 'gpt-test' },
          })
        ).status,
      ).toBe(200);
      const noKey = await call('POST', `/runs/${run.id}/launch`, {
        body: { ...destination, expected_model: 'gpt-test' },
      });
      expect(noKey.status).toBe(409);
      expect(noKey.json.error.message).toMatch(/OPENAI_API_KEY/);
      expect((await call('GET', `/runs/${run.id}`)).json.run.status).toBe('pending');
    } finally {
      resetConfigValue(db, 'default_model');
      if (savedOpenAI !== undefined) process.env.OPENAI_API_KEY = savedOpenAI;
      if (savedAnthropic !== undefined) process.env.ANTHROPIC_API_KEY = savedAnthropic;
    }
  });

  it('rejects an invalid LiteLLM proxy URL and an unknown provider in settings', async () => {
    expect(
      (await call('PUT', '/settings', { body: { litellm_base_url: 'ftp://proxy' } })).status,
    ).toBe(400);
    expect(
      (await call('PUT', '/settings', { body: { litellm_base_url: 'http://user:pw@proxy:4000' } }))
        .status,
    ).toBe(400);
    expect((await call('PUT', '/settings', { body: { default_provider: 'nope' } })).status).toBe(
      400,
    );
    const settings = await call('GET', '/settings');
    expect(settings.json.providers.map((p: { id: string }) => p.id)).toContain('litellm');
  });

  it('refuses to stop a run that this process is not executing', async () => {
    const run = (await call('GET', `/cases/${caseId}/runs`)).json.runs[0];
    const res = await call('POST', `/runs/${run.id}/stop`, { body: {} });
    expect(res.status).toBe(409);
  });

  it('exports a pending run as markdown or PDF and rejects unknown formats', async () => {
    const run = (await call('GET', `/cases/${caseId}/runs`)).json.runs[0];
    const md = await call('GET', `/runs/${run.id}/export?format=md`);
    expect(md.status).toBe(200);
    expect(md.headers.get('content-type')).toMatch(/text\/markdown/);
    expect(md.text).toMatch(/ha valore legale/i);
    expect(md.headers.get('content-disposition')).toBe(`attachment; filename="run-${run.id}.md"`);
    expect(md.headers.get('x-content-type-options')).toBe('nosniff');
    const json = await call('GET', `/runs/${run.id}`);
    expect(json.headers.get('x-content-type-options')).toBe('nosniff');
    expect(json.headers.get('content-disposition')).toBeNull();

    const pdfResponse = await fetch(url(`/runs/${run.id}/export?format=pdf&language=en`), {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    const pdf = Buffer.from(await pdfResponse.arrayBuffer());
    expect(pdfResponse.status).toBe(200);
    expect(pdfResponse.headers.get('content-type')).toBe('application/pdf');
    expect(pdfResponse.headers.get('content-disposition')).toBe(
      `attachment; filename="run-${run.id}.pdf"`,
    );
    expect(pdfResponse.headers.get('cache-control')).toBe('no-store');
    expect(pdfResponse.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Number(pdfResponse.headers.get('content-length'))).toBe(pdf.byteLength);
    expect(pdf.subarray(0, 5).toString('ascii')).toBe('%PDF-');

    const badLanguage = await call('GET', `/runs/${run.id}/export?format=pdf&language=fr`);
    expect(badLanguage.status).toBe(400);

    const bad = await call('GET', `/runs/${run.id}/export?format=bogus`);
    expect(bad.status).toBe(400);
  });

  it('returns results and a paged transcript for a run', async () => {
    const run = (await call('GET', `/cases/${caseId}/runs`)).json.runs[0];
    const results = await call('GET', `/runs/${run.id}/results`);
    expect(results.status).toBe(200);
    expect(results.json.results.outcomes).toEqual([]);

    const transcript = await call('GET', `/runs/${run.id}/transcript?limit=5&offset=0`);
    expect(transcript.json).toMatchObject({ entries: [], total: 0, limit: 5, offset: 0 });
  });

  it('returns 404 for an unknown run', async () => {
    const res = await call('GET', '/runs/run-missing');
    expect(res.status).toBe(404);
  });
});

describe('service errors', () => {
  it('maps every service error code to an HTTP status', async () => {
    const { toErrorResponse } = await import('../../src/api/http.js');
    const pairs: Array<[ServiceError['code'], number, string]> = [
      ['not_found', 404, 'not_found'],
      ['validation', 400, 'validation_failed'],
      ['conflict', 409, 'conflict'],
      ['precondition', 409, 'precondition_failed'],
      ['consent_required', 428, 'confirmation_required'],
      ['too_large', 413, 'payload_too_large'],
      ['budget_exceeded', 409, 'budget_exceeded'],
    ];
    for (const [serviceCode, status, httpCode] of pairs) {
      const mapped = toErrorResponse(new ServiceError(serviceCode, 'x'));
      expect(mapped.status, serviceCode).toBe(status);
      expect(mapped.body.error.code, serviceCode).toBe(httpCode);
    }
  });

  it('hides internal error details', async () => {
    const { toErrorResponse } = await import('../../src/api/http.js');
    const mapped = toErrorResponse(
      new Error('SQLITE_CORRUPT at /Users/someone/.legal-council/legal-council.db'),
    );
    expect(mapped.status).toBe(500);
    // `internal_error` is map-only: no route throws it, but any unexpected error must land here.
    expect(mapped.body.error.code).toBe('internal_error');
    expect(JSON.stringify(mapped.body)).not.toMatch(/Users|SQLITE/);
  });
});

describe('case name, deletion and document edits', () => {
  it('sets, renames and clears a case name', async () => {
    const created = await call('POST', '/cases', {
      body: {
        id: 'named-case',
        name: '  Causa Tizio  ',
        procedure_type: 'civil',
        role: 'attore',
        proceeding_start_date: '2024-01-15',
      },
    });
    expect(created.json.case.name).toBe('Causa Tizio');

    const renamed = await call('PATCH', '/cases/named-case', { body: { name: 'Causa Caio' } });
    expect(renamed.json.case.name).toBe('Causa Caio');

    const cleared = await call('PATCH', '/cases/named-case', { body: { name: null } });
    expect(cleared.json.case.name).toBeNull();

    const tooLong = await call('PATCH', '/cases/named-case', { body: { name: 'x'.repeat(121) } });
    expect(tooLong.status).toBe(400);
  });

  it('refuses a PATCH that is not JSON', async () => {
    const res = await call('PATCH', '/cases/named-case', {
      raw: 'name=x',
      headers: { 'Content-Type': 'text/plain' },
    });
    expect(res.status).toBe(415);
  });

  it('changes a document side and classification until the dossier is finalized', async () => {
    createCaseRecord(db, {
      id: 'edit-doc-case',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2024-01-15',
    });
    const uploaded = await call('POST', '/cases/edit-doc-case/documents', {
      body: {
        filename: 'prova.txt',
        side: 'attore',
        classification: 'other',
        content_base64: Buffer.from(SAMPLE_TEXT).toString('base64'),
      },
    });
    const documentId = uploaded.json.document.id;

    const edited = await call('PATCH', `/cases/edit-doc-case/documents/${documentId}`, {
      body: { side: 'convenuto', classification: 'evidence' },
    });
    expect(edited.status).toBe(200);
    expect(edited.json.document).toMatchObject({
      side: 'convenuto',
      classification: 'evidence',
      filename: 'prova.txt',
    });

    const invalid = await call('PATCH', `/cases/edit-doc-case/documents/${documentId}`, {
      body: { side: 'terzo' },
    });
    expect(invalid.status).toBe(400);

    await call('POST', '/cases/edit-doc-case/dossier/draft', { body: { mode: 'local' } });
    await call('POST', '/cases/edit-doc-case/dossier/finalize');
    const blocked = await call('PATCH', `/cases/edit-doc-case/documents/${documentId}`, {
      body: { side: 'attore' },
    });
    expect(blocked.status).toBe(409);
  });

  it('deletes a case with its documents, their managed copies and its runs', async () => {
    createCaseRecord(db, {
      id: 'delete-case',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2024-01-15',
    });
    const uploaded = await call('POST', '/cases/delete-case/documents', {
      body: {
        filename: 'da-cancellare.txt',
        side: 'attore',
        classification: 'claim',
        content_base64: Buffer.from(SAMPLE_TEXT).toString('base64'),
      },
    });
    const stored = (
      db.prepare('SELECT file_path FROM documents WHERE id = ?').get(uploaded.json.document.id) as {
        file_path: string;
      }
    ).file_path;
    expect(existsSync(stored)).toBe(true);

    const res = await call('DELETE', '/cases/delete-case');
    expect(res.status).toBe(204);
    expect(getCaseById(db, 'delete-case')).toBeUndefined();
    expect(existsSync(stored)).toBe(false);
    expect(
      db.prepare('SELECT COUNT(*) AS n FROM documents WHERE case_id = ?').get('delete-case'),
    ).toEqual({ n: 0 });

    const missing = await call('DELETE', '/cases/delete-case');
    expect(missing.status).toBe(404);
  });

  it('exposes the spend of a run in its view', async () => {
    const run = (await call('GET', '/cases/api-run-case/runs')).json.runs[0];
    expect(run.spend_usd).toBe(0);
  });
});

describe('raw document upload', () => {
  it('stores the document bytes sent as application/octet-stream', async () => {
    createCaseRecord(db, {
      id: 'raw-upload-case',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2024-01-15',
    });
    const res = await call('POST', '/cases/raw-upload-case/documents/raw', {
      raw: SAMPLE_TEXT,
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Document-Filename': encodeURIComponent('atto di citazione.txt'),
        'X-Document-Side': 'attore',
        'X-Document-Classification': 'claim',
      },
    });
    expect(res.status).toBe(201);
    expect(res.json.document.filename).toBe('atto di citazione.txt');
    const stored = db
      .prepare('SELECT file_path, size_bytes FROM documents WHERE id = ?')
      .get(res.json.document.id) as { file_path: string; size_bytes: number };
    expect(stored.size_bytes).toBe(Buffer.byteLength(SAMPLE_TEXT));
    expect(readFileSync(stored.file_path, 'utf8')).toBe(SAMPLE_TEXT);
  });

  it('warns about text that may be invisible, in the upload response only', async () => {
    const headers = (filename: string) => ({
      'Content-Type': 'application/octet-stream',
      'X-Document-Filename': filename,
      'X-Document-Side': 'attore',
      'X-Document-Classification': 'claim',
    });
    const white =
      '<w:p><w:r><w:rPr><w:color w:val="FFFFFF"/></w:rPr><w:t>Testo bianco</w:t></w:r></w:p>';
    const docx = Buffer.from(zipSync({ 'word/document.xml': Buffer.from(documentXml(white)) }));
    const flagged = await call('POST', '/cases/raw-upload-case/documents/raw', {
      raw: docx,
      headers: headers('bianco.docx'),
    });
    expect(flagged.status).toBe(201);
    expect(flagged.json.document.warnings).toEqual(['possibly_invisible_text']);
    const plain = await call('POST', '/cases/raw-upload-case/documents', {
      body: {
        filename: 'a.txt',
        side: 'attore',
        classification: 'claim',
        content_base64: Buffer.from('Testo.').toString('base64'),
      },
    });
    expect(plain.json.document.warnings).toEqual([]);
    const list = await call('GET', '/cases/raw-upload-case/documents');
    expect(list.json.documents[0]).not.toHaveProperty('warnings');
  });

  it('refuses the raw route with a JSON content type, and a missing filename header', async () => {
    const wrongType = await call('POST', '/cases/raw-upload-case/documents/raw', {
      raw: SAMPLE_TEXT,
      headers: { 'Content-Type': 'application/json' },
    });
    expect(wrongType.status).toBe(415);
    const noName = await call('POST', '/cases/raw-upload-case/documents/raw', {
      raw: SAMPLE_TEXT,
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Document-Side': 'attore',
        'X-Document-Classification': 'claim',
      },
    });
    expect(noName.status).toBe(400);
  });

  it('refuses a DELETE that is not JSON', async () => {
    const res = await call('DELETE', '/cases/raw-upload-case', {
      token: TOKEN,
      headers: { 'Content-Type': 'text/plain' },
    });
    expect(res.status).toBe(415);
  });
});

describe('documents with no extractable text', () => {
  const headers = (filename: string) => ({
    'Content-Type': 'application/octet-stream',
    'X-Document-Filename': encodeURIComponent(filename),
    'X-Document-Side': 'attore',
    'X-Document-Classification': 'claim',
  });
  const documentCount = (caseId: string) =>
    (
      db.prepare('SELECT COUNT(*) AS n FROM documents WHERE case_id = ?').get(caseId) as {
        n: number;
      }
    ).n;

  it('refuses a scanned PDF with a validation error and stores nothing', async () => {
    createCaseRecord(db, {
      id: 'scan-case',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2024-01-15',
    });
    const res = await call('POST', '/cases/scan-case/documents/raw', {
      raw: pdfWithPages([null, null]),
      headers: headers('scansione.pdf'),
    });
    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe('validation_failed');
    expect(res.json.error.message).toContain('no extractable text');
    expect(res.json.error.message).toContain('scanned PDFs are not supported');
    expect(documentCount('scan-case')).toBe(0);
  });

  it('refuses a blank text file through the JSON route', async () => {
    const res = await call('POST', '/cases/scan-case/documents', {
      body: {
        filename: 'vuoto.txt',
        side: 'attore',
        classification: 'claim',
        content_base64: Buffer.from('   \n  ').toString('base64'),
      },
    });
    expect(res.status).toBe(400);
    expect(res.json.error.message).toContain('no extractable text');
    expect(documentCount('scan-case')).toBe(0);
  });

  it('does not draft an empty section from a stored scanned PDF', async () => {
    createCaseRecord(db, {
      id: 'legacy-scan-case',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2024-01-15',
    });
    // Stored directly: the upload check above did not exist when this document was uploaded.
    uploadDocument(db, 'legacy-scan-case', {
      filename: 'scansione.pdf',
      data: pdfWithPages([null]),
      side: 'attore',
      classification: 'claim',
    });
    const res = await call('POST', '/cases/legacy-scan-case/dossier/draft', {
      body: { mode: 'local' },
    });
    expect(res.status).toBe(400);
    expect(res.json.error.message).toContain('scanned PDFs are not supported');
  });

  it('accepts a text-based PDF', async () => {
    const res = await call('POST', '/cases/scan-case/documents/raw', {
      raw: pdfWithPages(['Contratto di locazione']),
      headers: headers('contratto.pdf'),
    });
    expect(res.status).toBe(201);
    expect(documentCount('scan-case')).toBe(1);
  });
});

describe('insights', () => {
  const INSIGHTS_CASE = 'insights-api-case';

  beforeAll(() => {
    createCaseRecord(db, {
      id: INSIGHTS_CASE,
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2024-01-15',
    });
    seedRun(db, INSIGHTS_CASE, {
      id: 'ins-run-1',
      subRuns: [
        {
          id: 'ins-run-1-1',
          normalized: 'favourable',
          ruling: ruling(
            'Pagamento non ricevuto.',
            'Art. 1218 c.c. inadempimento provato.',
            'Il Tribunale accoglie la domanda.',
          ),
        },
        {
          id: 'ins-run-1-2',
          normalized: 'partial',
          ruling: ruling(
            'Dati parziali.',
            'Art. 2697 c.c. prova documentale.',
            "Il Tribunale dispone un'istruzione integrativa.",
          ),
        },
      ],
    });
  });

  it('generates insights for language en and returns the structured data', async () => {
    const res = await call('POST', `/cases/${INSIGHTS_CASE}/insights`, {
      body: { language: 'en' },
    });
    expect(res.status).toBe(200);
    expect(res.json.insights).toMatchObject({ case_id: INSIGHTS_CASE, run_ids: ['ins-run-1'] });
    expect(Array.isArray(res.json.insights.strengths)).toBe(true);
    expect(Array.isArray(res.json.insights.weaknesses)).toBe(true);
    expect(res.json.insights.actionable_points.length).toBeGreaterThan(0);
  });

  it('returns the same structured data from GET after a regeneration', async () => {
    const generated = await call('POST', `/cases/${INSIGHTS_CASE}/insights`, {
      body: { language: 'it' },
    });
    expect(generated.status).toBe(200);
    const read = await call('GET', `/cases/${INSIGHTS_CASE}/insights`);
    expect(read.status).toBe(200);
    expect(read.json.insights.actionable_points).toEqual(generated.json.insights.actionable_points);
    expect(read.json.insights.strengths).toEqual(generated.json.insights.strengths);
  });

  it('answers 409 and deletes the stored insights once the case has no completed run', async () => {
    db.prepare("UPDATE runs SET status = 'stopped' WHERE case_id = ?").run(INSIGHTS_CASE);
    const res = await call('POST', `/cases/${INSIGHTS_CASE}/insights`, { body: {} });
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe('precondition_failed');
    const read = await call('GET', `/cases/${INSIGHTS_CASE}/insights`);
    expect(read.status).toBe(404);
  });
});

describe('outcome labels follow the case role', () => {
  it.each([
    ['attore', 'favourable'],
    ['resistente', 'unfavourable'],
  ] as const)('shows a %s case a granted claim as %s', async (role, expected) => {
    const caseId = `outcome-role-${role}`;
    createCaseRecord(db, {
      id: caseId,
      procedure_type: 'civil',
      role,
      proceeding_start_date: '2024-01-15',
    });
    seedRun(db, caseId, {
      id: `${caseId}-run`,
      subRuns: [
        {
          id: `${caseId}-run-1`,
          normalized: 'favourable',
          ruling: ruling('Fatti.', 'Diritto.', 'Il Tribunale accoglie la domanda.'),
        },
      ],
    });
    const results = await call('GET', `/runs/${caseId}-run/results`);
    expect(results.status).toBe(200);
    expect(results.json.results.outcomes[0].normalized_outcome).toBe(expected);
    const exported = await call('GET', `/runs/${caseId}-run/export?format=json`);
    expect(exported.status).toBe(200);
    expect(exported.json.outcomes[0].normalized_outcome).toBe(expected);
  });
});

// ─── Error contract ──────────────────────────────────────────────────────────
//
// Every status+code pair a client can receive from the local API, pinned here so later
// tickets cannot change an error envelope silently. `internal_error` (500) is map-only —
// no route throws it — and is covered by the `service errors` tests above.

describe('API error contract', () => {
  const ERROR_CASE = 'error-contract-case';
  const UNFINISHED_CASE = 'error-contract-unfinalized-case';
  const LAUNCH_CASE = 'error-contract-launch-case';
  let launchRunId: string;

  beforeAll(async () => {
    const caseBody = {
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2024-01-15',
    };
    expect((await call('POST', '/cases', { body: { id: ERROR_CASE, ...caseBody } })).status).toBe(
      201,
    );
    expect(
      (await call('POST', '/cases', { body: { id: UNFINISHED_CASE, ...caseBody } })).status,
    ).toBe(201);
    expect((await call('POST', '/cases', { body: { id: LAUNCH_CASE, ...caseBody } })).status).toBe(
      201,
    );
    expect(
      (
        await call('POST', `/cases/${LAUNCH_CASE}/documents`, {
          body: {
            filename: 'base.txt',
            side: 'attore',
            classification: 'claim',
            content_base64: Buffer.from(SAMPLE_TEXT).toString('base64'),
          },
        })
      ).status,
    ).toBe(201);
    expect(
      (await call('POST', `/cases/${LAUNCH_CASE}/dossier/draft`, { body: { mode: 'local' } }))
        .status,
    ).toBe(200);
    expect((await call('POST', `/cases/${LAUNCH_CASE}/dossier/finalize`)).status).toBe(200);
    const created = await call('POST', `/cases/${LAUNCH_CASE}/runs`, {
      body: { procedure_id: 'civil_ordinary', n_runs: 1, cost_cap_usd: 1 },
    });
    expect(created.status).toBe(201);
    launchRunId = created.json.run.id;
  });

  async function launchOverBudget(): Promise<{ status: number; json: any; text: string }> {
    const directory = mkdtempSync(join(tmpdir(), 'api-budget-contract-'));
    const fileDb = new Database(join(directory, 'test.sqlite'));
    const api = createApiServer({ db: fileDb, token: TOKEN, logger: () => {} });
    const envNames = [
      'LC_CONFIG_DEFAULT_PROVIDER',
      'LC_CONFIG_DEFAULT_MODEL',
      'LC_CONFIG_LITELLM_BASE_URL',
      'LC_CONFIG_GLOBAL_BUDGET_USD',
      'LITELLM_API_KEY',
    ] as const;
    const savedEnv = envNames.map((name) => [name, process.env[name]] as const);
    const spawn = exitWorker.spawnStrictV2HandshakenExitWorker;
    const child = vi
      .spyOn(exitWorker, 'spawnStrictV2HandshakenExitWorker')
      .mockImplementation((binding, command, _args, options, timeout, startup, gated, graceful) =>
        spawn(
          binding,
          command,
          [
            fileURLToPath(new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url)),
            fileURLToPath(
              new URL('../../src/services/strict-v2-supervised-child.ts', import.meta.url),
            ),
          ],
          options,
          timeout,
          startup,
          gated,
          graceful,
        ),
      );
    try {
      for (const name of envNames) delete process.env[name];
      process.env.LITELLM_API_KEY = 'budget-contract-test';
      fileDb.pragma('journal_mode = WAL');
      fileDb.pragma('foreign_keys = ON');
      fileDb.pragma('recursive_triggers = ON');
      applyMigrations(fileDb);
      const apiBase = `${(await api.listen(0, '127.0.0.1')).url}/api/v1`;
      const request = async (method: string, path: string, body?: unknown) => {
        const response = await fetch(`${apiBase}${path}`, {
          method,
          headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await response.text();
        return { status: response.status, json: text ? JSON.parse(text) : undefined, text };
      };
      expect(
        (
          await request('POST', '/cases', {
            id: LAUNCH_CASE,
            procedure_type: 'civil',
            role: 'attore',
            proceeding_start_date: '2024-01-15',
          })
        ).status,
      ).toBe(201);
      expect(
        (
          await request('POST', `/cases/${LAUNCH_CASE}/documents`, {
            filename: 'base.txt',
            side: 'attore',
            classification: 'claim',
            content_base64: Buffer.from(SAMPLE_TEXT).toString('base64'),
          })
        ).status,
      ).toBe(201);
      expect(
        (await request('POST', `/cases/${LAUNCH_CASE}/dossier/draft`, { mode: 'local' })).status,
      ).toBe(200);
      expect((await request('POST', `/cases/${LAUNCH_CASE}/dossier/finalize`)).status).toBe(200);
      const created = await request('POST', `/cases/${LAUNCH_CASE}/runs`, {
        procedure_id: 'civil_ordinary',
        n_runs: 1,
        cost_cap_usd: 1,
      });
      expect(created.status).toBe(201);
      const settings = await request('PUT', '/settings', {
        default_provider: 'litellm',
        // A cheap catalog model, so the cap of 1 covers one call and only the budget refuses.
        default_model: 'gpt-6-luna',
        litellm_base_url: 'http://127.0.0.1:1/v1',
        global_budget_usd: '0.5',
      });
      expect(settings.status).toBe(200);
      const result = await request('POST', `/runs/${created.json.run.id}/launch`, {
        confirm_cost: true,
        expected_provider: 'litellm',
        expected_model: 'gpt-6-luna',
        expected_base_url: 'http://127.0.0.1:1/v1',
      });
      expect(child).toHaveBeenCalledOnce();
      expect(
        fileDb.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(created.json.run.id),
      ).toBe('pending');
      expect(
        fileDb
          .prepare('SELECT count(*) FROM runs WHERE parent_run_id = ?')
          .pluck()
          .get(created.json.run.id),
      ).toBe(0);
      expect(
        fileDb
          .prepare('SELECT count(*) FROM strict_v2_roots WHERE root_id = ?')
          .pluck()
          .get(created.json.run.id),
      ).toBe(0);
      return result;
    } finally {
      await api.close();
      child.mockRestore();
      fileDb.close();
      rmSync(directory, { recursive: true, force: true });
      for (const [name, value] of savedEnv) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }

  const rows: Array<{
    name: string;
    status: number;
    code: string;
    request: () => Promise<{ status: number; json: any }>;
  }> = [
    {
      name: 'unauthorized (401) without a bearer token',
      status: 401,
      code: 'unauthorized',
      request: () => call('GET', '/cases', { token: null }),
    },
    {
      name: 'forbidden_host (403) for a non-loopback Host header',
      status: 403,
      code: 'forbidden_host',
      request: () =>
        plainRequest({
          method: 'GET',
          path: '/health',
          host: `evil.example:${new URL(base).port}`,
        }),
    },
    {
      name: 'forbidden_origin (403) for a browser origin outside the allowlist',
      status: 403,
      code: 'forbidden_origin',
      request: () =>
        call('GET', '/health', { token: null, headers: { Origin: 'https://attacker.example' } }),
    },
    {
      name: 'not_found (404) for an unknown route',
      status: 404,
      code: 'not_found',
      request: () => call('GET', '/nope'),
    },
    {
      name: 'method_not_allowed (405) for the wrong method on a route',
      status: 405,
      code: 'method_not_allowed',
      request: () => call('DELETE', '/health'),
    },
    {
      name: 'unsupported_media_type (415) for a non-JSON state-changing request',
      status: 415,
      code: 'unsupported_media_type',
      request: () =>
        call('POST', '/cases', {
          raw: 'procedure_type=civil',
          headers: { 'Content-Type': 'text/plain' },
        }),
    },
    {
      name: 'invalid_json (400) for a malformed body',
      status: 400,
      code: 'invalid_json',
      request: () =>
        call('POST', '/cases', { raw: '{"id":', headers: { 'Content-Type': 'application/json' } }),
    },
    {
      name: 'validation_failed (400) for a missing field',
      status: 400,
      code: 'validation_failed',
      request: () =>
        call('POST', '/cases', { body: { role: 'attore', proceeding_start_date: '2024-01-15' } }),
    },
    {
      name: 'not_found (404) for a missing resource',
      status: 404,
      code: 'not_found',
      request: () => call('GET', '/cases/does-not-exist'),
    },
    {
      name: 'conflict (409) for a duplicate case id',
      status: 409,
      code: 'conflict',
      request: () =>
        call('POST', '/cases', {
          body: {
            id: ERROR_CASE,
            procedure_type: 'civil',
            role: 'attore',
            proceeding_start_date: '2024-01-15',
          },
        }),
    },
    {
      name: 'precondition_failed (409) for creating a run before the dossier is finalized',
      status: 409,
      code: 'precondition_failed',
      request: () =>
        call('POST', `/cases/${UNFINISHED_CASE}/runs`, {
          body: { procedure_id: 'civil_ordinary', n_runs: 1 },
        }),
    },
    {
      name: 'confirmation_required (428) for a launch without confirm_cost',
      status: 428,
      code: 'confirmation_required',
      request: () => call('POST', `/runs/${launchRunId}/launch`, { body: {} }),
    },
    {
      name: 'budget_exceeded (409) when the run cap does not fit the global budget',
      status: 409,
      code: 'budget_exceeded',
      request: launchOverBudget,
    },
    {
      name: 'payload_too_large (413) for a raw body over the limit',
      status: 413,
      code: 'payload_too_large',
      request: () =>
        plainRequest({
          method: 'POST',
          path: `/cases/${LAUNCH_CASE}/documents/raw`,
          headers: {
            Authorization: `Bearer ${TOKEN}`,
            'Content-Type': 'application/octet-stream',
            'X-Document-Filename': 'oversized.bin',
            'X-Document-Side': 'attore',
            'X-Document-Classification': 'other',
          },
          body: Buffer.alloc(MAX_RAW_BODY_BYTES + 1),
        }),
    },
  ];

  for (const row of rows) {
    it(`answers ${row.name}`, async () => {
      const res = await row.request();
      expect(res.status).toBe(row.status);
      expect(res.json?.error?.code).toBe(row.code);
      expect(typeof res.json?.error?.message).toBe('string');
      expect(res.json.error.message.length).toBeGreaterThan(0);
    });
  }
});
