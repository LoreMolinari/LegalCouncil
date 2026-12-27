import { expect, liveToken, test } from './fixtures';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

test('clean mock interruption persists a checkpoint without enabling public resume', async ({
  page,
  request,
}) => {
  const gateDir = process.env.LC_LIVE_GATE_DIR;
  const gatePointer = process.env.LC_LIVE_GATE_POINTER;
  if (!gateDir || !gatePointer) throw new Error('Live mock gate directory was not initialized');
  const home = await readFile(resolve(gateDir, 'home'), 'utf8');
  execFileSync(
    process.execPath,
    [resolve(root, 'dist/cli/index.js'), '--yes', 'demo', 'seed', '--case', 'civil'],
    { cwd: root, env: { ...process.env, HOME: home }, timeout: 120_000 },
  );
  await writeFile(await readFile(gatePointer, 'utf8'), '');

  const headers = { Authorization: `Bearer ${liveToken(home)}` };
  const casesResponse = await request.get('/api/v1/cases', { headers });
  expect(casesResponse.status()).toBe(200);
  const cases = (await casesResponse.json()).cases;
  expect(cases).toHaveLength(1);
  const caseId = cases[0].id;

  await page.goto(`/cases/${caseId}?tab=simulation`);
  await page.getByRole('button', { name: 'Ho compreso e accetto' }).click();
  await page.getByRole('button', { name: 'Stima costo' }).click();
  await page.getByRole('button', { name: 'Crea esecuzione' }).click();
  await page.getByLabel(/Confermo il costo stimato/).check();
  const launchResponse = page.waitForResponse(
    (response) =>
      /\/runs\/[^/]+\/launch$/.test(response.url()) && response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Avvia esecuzione' }).click();
  const launched = await launchResponse;
  expect(launched.status()).toBe(202);
  const runId = (await launched.json()).run.id;
  const runUrl = `/api/v1/runs/${runId}`;
  const readRun = async () => {
    const response = await request.get(runUrl, { headers });
    expect(response.status()).toBe(200);
    return (await response.json()).run;
  };
  await expect.poll(async () => (await readRun()).status, { timeout: 120_000 }).toBe('errored');

  const db = new Database(resolve(home, '.legal-council/legal-council.db'), { readonly: true });
  try {
    const receipts = db
      .prepare(
        `SELECT call_id, phase, child_id, turn_ordinal, actor_index
         FROM strict_v2_call_receipts WHERE root_id = ? ORDER BY rowid`,
      )
      .all(runId) as { call_id: string; phase: string }[];
    expect(receipts.length).toBeGreaterThan(0);
    const dispatched = receipts.filter((receipt) => receipt.phase === 'dispatch');
    const succeeded = receipts.filter((receipt) => receipt.phase === 'success');
    expect(succeeded).toHaveLength(dispatched.length);
    expect(new Set(succeeded.map((receipt) => receipt.call_id))).toEqual(
      new Set(dispatched.map((receipt) => receipt.call_id)),
    );
    expect(receipts.filter((receipt) => receipt.phase === 'failure')).toHaveLength(0);
    expect(
      db
        .prepare('SELECT state FROM strict_v2_attempts WHERE root_id = ? AND generation = 1')
        .pluck()
        .get(runId),
    ).toBe('drained');
    expect(
      db
        .prepare('SELECT child_revision FROM strict_v2_checkpoints WHERE root_id = ?')
        .pluck()
        .get(runId),
    ).toBeGreaterThan(0);

    const transcriptResponse = await request.get(`${runUrl}/transcript?after=0&limit=200`, {
      headers,
    });
    expect(transcriptResponse.status()).toBe(200);
    const transcript = (await transcriptResponse.json()).entries;
    expect(transcript).toHaveLength(succeeded.length);
    const preview = await request.get(`${runUrl}/resume-preview`, { headers });
    expect(preview.status()).toBe(404);

    await page.reload();
    await expect(page.getByRole('button', { name: 'Riprendi esecuzione' })).toHaveCount(0);
    expect(
      (await (await request.get(`${runUrl}/transcript?after=0&limit=200`, { headers })).json())
        .entries,
    ).toEqual(transcript);
  } finally {
    db.close();
  }
});
