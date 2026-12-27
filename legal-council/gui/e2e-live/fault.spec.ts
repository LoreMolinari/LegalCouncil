import { expect, liveToken, test } from './fixtures';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

test('post-dispatch mock failure retains its reservation and remains ineligible after reload', async ({
  page,
  request,
}) => {
  const gateDir = process.env.LC_LIVE_GATE_DIR;
  if (!gateDir) throw new Error('Live mock gate directory was not initialized');
  const headers = { Authorization: `Bearer ${liveToken()}` };
  const existingCases = await request.get('/api/v1/cases', { headers });
  expect(existingCases.status()).toBe(200);
  for (const caseRecord of (await existingCases.json()).cases) {
    const deleted = await request.delete(`/api/v1/cases/${caseRecord.id}`, {
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    expect(deleted.status()).toBe(204);
  }
  const home = await readFile(resolve(gateDir, 'home'), 'utf8');
  execFileSync(
    process.execPath,
    [resolve(root, 'dist/cli/index.js'), '--yes', 'demo', 'seed', '--case', 'civil'],
    { cwd: root, env: { ...process.env, HOME: home }, timeout: 120_000 },
  );

  const casesResponse = await request.get('/api/v1/cases', { headers });
  expect(casesResponse.status()).toBe(200);
  const cases = (await casesResponse.json()).cases;
  expect(cases).toHaveLength(1);
  const caseId = cases[0].id;

  const created = await request.post(`/api/v1/cases/${caseId}/runs`, {
    headers,
    data: { procedure_id: 'civil_ordinary', n_runs: 1 },
  });
  expect(created.status()).toBe(201);
  const runId = (await created.json()).run.id;
  const runUrl = `/api/v1/runs/${runId}`;
  const launched = await request.post(`${runUrl}/launch`, {
    headers,
    data: {
      confirm_cost: true,
      expected_provider: 'mock',
      expected_model: 'mock',
      expected_base_url: '',
    },
  });
  expect(launched.status()).toBe(202);

  const readRun = async () => {
    const response = await request.get(runUrl, { headers });
    expect(response.status()).toBe(200);
    return (await response.json()).run;
  };
  const db = new Database(resolve(home, '.legal-council/legal-council.db'), { readonly: true });
  const readEvidence = () => ({
    reservation: db
      .prepare(
        `SELECT runs.status, runs.parent_run_id, runs.cost_cap_usd, strict_v2_roots.full_cap
         FROM runs JOIN strict_v2_roots ON strict_v2_roots.root_id = runs.id
         WHERE runs.id = ?`,
      )
      .get(runId),
    receipts: db
      .prepare(
        `SELECT call_id, phase, receipt_bytes FROM strict_v2_call_receipts
         WHERE root_id = ? ORDER BY rowid`,
      )
      .all(runId) as { call_id: string; phase: string; receipt_bytes: Buffer }[],
  });
  try {
    await expect
      .poll(() => readEvidence().receipts.map((receipt) => receipt.phase), { timeout: 120_000 })
      .toEqual(['dispatch', 'success', 'dispatch', 'failure']);
    const evidence = readEvidence();
    const failed = await readRun();
    expect(failed).toMatchObject({
      id: runId,
      status: 'running',
      error_message: null,
    });
    expect(evidence.reservation).toEqual({
      status: 'running',
      parent_run_id: null,
      cost_cap_usd: failed.cost_cap_usd,
      full_cap: failed.cost_cap_usd,
    });
    expect(failed.cost_cap_usd).toBeGreaterThan(0);
    expect(evidence.receipts[0].call_id).toBe(evidence.receipts[1].call_id);
    expect(evidence.receipts[2].call_id).toBe(evidence.receipts[3].call_id);
    expect(evidence.receipts[2].call_id).not.toBe(evidence.receipts[0].call_id);
    expect(JSON.parse(evidence.receipts[3].receipt_bytes.toString('utf8'))).toMatchObject({
      error: 'Provider or resolution failed; outcome uncertain',
      cost: null,
    });
    const transcriptResponse = await request.get(`${runUrl}/transcript?after=0&limit=200`, {
      headers,
    });
    expect(transcriptResponse.status()).toBe(200);
    const transcript = await transcriptResponse.json();
    expect(transcript.entries).toHaveLength(1);
    expect(transcript.entries[0]).toMatchObject({
      run_id: `${runId}-1`,
      is_ai_generated: true,
      content: expect.stringContaining('Atto simulato:'),
    });

    const previewResponse = await request.get(`${runUrl}/resume-preview`, { headers });
    expect(previewResponse.status()).toBe(404);

    let resumeRequests = 0;
    page.on('request', (browserRequest) => {
      if (browserRequest.method() === 'POST' && browserRequest.url().endsWith(`${runUrl}/resume`)) {
        resumeRequests += 1;
      }
    });
    await page.goto(`/cases/${caseId}?tab=simulation`);
    await page.getByRole('button', { name: 'Ho compreso e accetto' }).click();
    await expect(page.getByText('In esecuzione').first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Riprendi esecuzione' })).toHaveCount(0);
    await page.reload();
    await expect(page.getByText('In esecuzione').first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Riprendi esecuzione' })).toHaveCount(0);
    expect(resumeRequests).toBe(0);

    expect((await request.post(`${runUrl}/resume`, { headers, data: {} })).status()).toBe(404);
    expect(
      (await request.get(`${runUrl}/resume-requests/live-fault-refusal`, { headers })).status(),
    ).toBe(404);
    expect(resumeRequests).toBe(0);
    expect(await readRun()).toMatchObject({ id: runId, status: 'running' });
    expect(
      (await (await request.get(`${runUrl}/transcript?after=0&limit=200`, { headers })).json())
        .entries,
    ).toEqual(transcript.entries);
    expect(readEvidence()).toEqual(evidence);
  } finally {
    db.close();
  }
});
