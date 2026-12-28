import { expect, liveGuiKey, liveToken, test } from './fixtures';
import { execFileSync } from 'node:child_process';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

test('seeded case runs through the real GUI and local API', async ({ page, request }) => {
  const gatePointer = process.env.LC_LIVE_GATE_POINTER;
  const gateDir = process.env.LC_LIVE_GATE_DIR;
  if (!gatePointer || !gateDir) throw new Error('Live mock gate directory was not initialized');
  await unlink(await readFile(gatePointer, 'utf8')).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  const setupHeaders = { Authorization: `Bearer ${liveToken()}` };
  const casesResponse = await request.get('/api/v1/cases', { headers: setupHeaders });
  expect(casesResponse.status()).toBe(200);
  for (const caseRecord of (await casesResponse.json()).cases) {
    const deleted = await request.delete(`/api/v1/cases/${caseRecord.id}`, {
      headers: setupHeaders,
    });
    expect(deleted.status()).toBe(204);
  }
  const home = await readFile(resolve(gateDir, 'home'), 'utf8');
  execFileSync(
    process.execPath,
    [resolve(root, 'dist/cli/index.js'), '--yes', 'demo', 'seed', '--case', 'civil'],
    { cwd: root, env: { ...process.env, HOME: home }, timeout: 120_000 },
  );
  await page.goto('/');
  const disclaimer = page.getByRole('dialog', { name: 'Avviso importante' });
  await expect(disclaimer).toContainText('non sostituiscono il parere di un professionista');
  await expect(disclaimer).toContainText('Il provider mock opera senza rete');
  await page.getByRole('button', { name: 'Ho compreso e accetto' }).click();
  await expect(disclaimer).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
  await page.reload();
  await expect(disclaimer).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();

  const recent = page.getByRole('heading', { name: 'Pratiche recenti' }).locator('..');
  await expect(recent.locator('li')).toHaveCount(1);
  await recent.locator('li button').click();
  await expect(page.getByRole('heading', { name: 'Documenti della pratica' })).toBeVisible();
  await expect(page.locator('#panel-documents li')).toHaveCount(6);

  await page.getByRole('tab', { name: 'Dossier' }).click();
  await page.getByRole('button', { name: 'Riapri dossier' }).click();
  await page.getByRole('tab', { name: 'Documenti' }).click();
  await page.getByLabel('Classificazione', { exact: true }).selectOption('evidence');
  const uploaded = page.waitForResponse(
    (response) =>
      response.url().endsWith('/documents/raw') && response.request().method() === 'POST',
  );
  const evidence = 'Prova univoca caricata dalla verifica browser.';
  await page.locator('#doc-file').setInputFiles({
    name: 'prova-e2e.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from(evidence),
  });
  const uploadResponse = await uploaded;
  expect(uploadResponse.status()).toBe(201);
  expect((await uploadResponse.json()).document).toMatchObject({
    filename: 'prova-e2e.txt',
    side: 'attore',
    classification: 'evidence',
  });
  const documentRow = page.locator('#panel-documents li').filter({ hasText: 'prova-e2e.txt' });
  await expect(documentRow).toContainText('Attore · Prova');
  await documentRow
    .getByRole('button', { name: 'Modifica parte o classificazione: prova-e2e.txt' })
    .click();
  await documentRow.getByLabel('Parte', { exact: true }).selectOption('convenuto');
  await documentRow.getByLabel('Classificazione', { exact: true }).selectOption('testimony');
  const updated = page.waitForResponse(
    (response) =>
      /\/documents\/[^/]+$/.test(response.url()) && response.request().method() === 'PATCH',
  );
  await documentRow.getByRole('button', { name: 'Salva modifiche' }).click();
  expect((await updated).status()).toBe(200);
  await expect(documentRow).toContainText('Convenuto · Testimonianza');
  await page.reload();
  await expect(page.getByRole('tab', { name: 'Documenti' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(documentRow).toContainText('Convenuto · Testimonianza');

  await page.getByRole('tab', { name: 'Dossier' }).click();
  await expect(page.getByText(/Mock locale \(senza rete\)/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Crea bozza con IA' })).toBeDisabled();
  await page.getByLabel(/Capisco che il testo estratto/).check();
  const drafted = page.waitForResponse(
    (response) =>
      response.url().includes('/dossier/draft') && response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Crea bozza con IA' }).click();
  const draftResponse = await drafted;
  expect(draftResponse.status()).toBe(200);
  expect(draftResponse.request().postDataJSON()).toMatchObject({
    mode: 'ai',
    provider_disclosure_confirmed: true,
    expected_provider: 'mock',
    expected_base_url: '',
    expected_model: 'mock',
  });
  expect((await draftResponse.json()).dossier).toMatchObject({
    finalized: false,
    facts: expect.stringContaining(evidence),
  });
  await expect(page.getByText(new RegExp(evidence.replace('.', '\\.')))).toBeVisible();
  await page.getByRole('button', { name: 'Finalizza dossier' }).click();
  await expect(page.getByRole('button', { name: 'Riapri dossier' })).toBeVisible();
  await page.getByRole('tab', { name: 'Documenti' }).click();
  await expect(
    documentRow.getByRole('button', { name: 'Modifica parte o classificazione: prova-e2e.txt' }),
  ).toHaveAttribute('aria-disabled', 'true');
  await expect(documentRow).toContainText('Bloccato: il dossier è finalizzato.');

  await page.getByRole('tab', { name: 'Simulazione' }).click();
  await page.getByRole('button', { name: 'Stima costo' }).click();
  await page.getByRole('button', { name: 'Crea esecuzione' }).click();
  await expect(page.getByRole('button', { name: 'Avvia esecuzione' })).toBeDisabled();
  await page.getByLabel(/Confermo il costo stimato/).check();
  const launched = page.waitForResponse(
    (response) =>
      /\/runs\/[^/]+\/launch$/.test(response.url()) && response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Avvia esecuzione' }).click();
  const launchResponse = await launched;
  expect(launchResponse.status()).toBe(202);
  const { run } = await launchResponse.json();
  expect(run.id).toBeTruthy();

  await page.getByRole('tab', { name: 'Aula' }).click();
  await expect(page.getByRole('heading', { name: 'Aula simulata' })).toBeVisible();
  await page.getByRole('button', { name: 'Trascrizione' }).click();
  await expect(page.getByRole('heading', { name: 'Trascrizione leggibile' })).toBeVisible();
  await expect(
    page
      .getByRole('log', { name: 'Trascrizione leggibile' })
      .locator('[title="AI-generated"]')
      .first(),
  ).toBeVisible({ timeout: 120_000 });

  const headers = { Authorization: `Bearer ${liveToken()}` };
  const runUrl = `/api/v1/runs/${run.id}`;
  const getRun = async () => {
    const response = await page.request.get(runUrl, { headers });
    expect(response.status()).toBe(200);
    return (await response.json()).run;
  };
  const transcript = async () => {
    const response = await page.request.get(`${runUrl}/transcript?after=0&limit=200`, { headers });
    expect(response.status()).toBe(200);
    return response.json();
  };
  expect(await getRun()).toMatchObject({
    id: run.id,
    status: 'running',
    active_in_this_process: true,
  });
  const beforeReload = await transcript();
  expect(beforeReload.entries).toHaveLength(1);
  expect(beforeReload.entries[0]).toMatchObject({
    run_id: `${run.id}-1`,
    is_ai_generated: true,
    content: expect.stringContaining('Atto simulato:'),
  });
  const log = page.getByRole('log', { name: 'Trascrizione leggibile' });
  const firstAct = beforeReload.entries[0].content.split('\n')[0];
  await expect(log.getByText(firstAct, { exact: false })).toHaveCount(1);

  await page.reload();
  await expect(page.getByRole('tab', { name: 'Aula' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#courtroom-run')).toHaveValue(run.id);
  await page.getByRole('button', { name: 'Trascrizione' }).click();
  await expect(log.getByText(firstAct, { exact: false })).toHaveCount(1);
  await expect(log.locator('[title="AI-generated"]')).toHaveCount(1);
  expect(await getRun()).toMatchObject({
    id: run.id,
    status: 'running',
    active_in_this_process: true,
  });
  expect((await transcript()).entries).toEqual(beforeReload.entries);

  await writeFile(await readFile(gatePointer, 'utf8'), '');
  await expect.poll(async () => (await getRun()).status, { timeout: 120_000 }).toBe('completed');
  await expect.poll(async () => (await transcript()).entries.length).toBeGreaterThan(1);
  const completedTranscript = await transcript();
  expect(completedTranscript.entries[0]).toEqual(beforeReload.entries[0]);
  expect(new Set(completedTranscript.entries.map((entry: { id: number }) => entry.id)).size).toBe(
    completedTranscript.entries.length,
  );
  await expect(log.locator('[title="AI-generated"]')).toHaveCount(
    completedTranscript.entries.length,
    { timeout: 120_000 },
  );
  await expect(log.getByText(firstAct, { exact: false })).toHaveCount(1);

  await page.getByRole('tab', { name: 'Risultati' }).click();
  await expect(page.getByRole('heading', { name: 'Esiti simulati' })).toBeVisible({
    timeout: 120_000,
  });
  await expect(page.getByText('Questa esecuzione non ha prodotto esiti.')).toHaveCount(0);
  const resultsResponse = await page.request.get(`${runUrl}/results`, { headers });
  expect(resultsResponse.status()).toBe(200);
  const { results } = await resultsResponse.json();
  expect(results.transcript_count).toBe(completedTranscript.entries.length);
  const simulatedOutcomes = results.outcomes.filter(
    (outcome: { labelled_simulata: boolean }) => outcome.labelled_simulata,
  );
  expect(simulatedOutcomes).toHaveLength(1);
  expect(simulatedOutcomes[0].dispositivo).toContain('Accoglimento simulato della domanda.');
  const outcome = page.locator('#outcomes-title').locator('..').locator('article');
  await expect(outcome).toHaveCount(simulatedOutcomes.length);
  await expect(outcome).toContainText('Simulata');
  await expect(outcome).toContainText(simulatedOutcomes[0].dispositivo);
  await expect(
    page.getByText('Ogni esito qui sotto è una simulazione.', { exact: false }),
  ).toBeVisible();

  await page.getByRole('tab', { name: 'Analisi' }).click();
  const generated = page.waitForResponse(
    (response) => response.url().endsWith('/insights') && response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Genera analisi' }).click();
  const insightsResponse = await generated;
  expect(insightsResponse.status()).toBe(200);
  const generatedInsights = (await insightsResponse.json()).insights;
  expect(generatedInsights.run_ids).toEqual([run.id]);
  expect(generatedInsights.case_id).toBe(run.case_id);
  expect(generatedInsights.actionable_points.length).toBeGreaterThan(0);
  const firstAction = generatedInsights.actionable_points[0].title;
  expect(firstAction).toBeTruthy();
  await expect(page.getByRole('heading', { name: 'Punti di forza' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Punti operativi' })).toContainText(firstAction);
  await page.reload();
  await expect(page.getByRole('tab', { name: 'Analisi' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('heading', { name: 'Punti di forza' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Punti operativi' })).toContainText(firstAction);
  const storedInsights = await page.request.get(`/api/v1/cases/${run.case_id}/insights`, {
    headers,
  });
  expect(storedInsights.status()).toBe(200);
  expect((await storedInsights.json()).insights).toEqual(generatedInsights);

  await page.getByRole('tab', { name: 'Risultati' }).click();
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'JSON (.json)' }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toContain(run.id);
  const stream = await download.createReadStream();
  let content = '';
  for await (const chunk of stream) content += chunk.toString();
  const exported = JSON.parse(content);
  expect(exported.run).toMatchObject({ id: run.id, status: 'completed' });
  expect(exported.run.case_id).toBe(run.case_id);
  expect(exported.outcomes).toEqual(
    expect.arrayContaining([expect.objectContaining({ labelled_simulata: true })]),
  );
  expect(exported.transcript_count).toBeGreaterThan(0);
  expect(exported.transcript).toHaveLength(exported.transcript_count);
  expect(exported.transcript).toEqual(completedTranscript.entries);
  expect(exported.outcomes).toEqual(results.outcomes);
  expect(exported.transcript_count).toBe(results.transcript_count);
  expect(exported.total_spend_usd).toBe(results.total_spend_usd);
  expect(exported.transcript).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        is_ai_generated: true,
        content: expect.stringContaining('simulat'),
      }),
    ]),
  );

  for (const format of [
    { label: 'Markdown (.md)', extension: 'md' },
    { label: 'Testo (.txt)', extension: 'txt' },
  ]) {
    const nextDownload = page.waitForEvent('download');
    await page.getByRole('button', { name: format.label }).click();
    const proseDownload = await nextDownload;
    expect(proseDownload.suggestedFilename()).toBe(
      `legal-council-run-${run.id}.${format.extension}`,
    );
    const proseStream = await proseDownload.createReadStream();
    let prose = '';
    for await (const chunk of proseStream) prose += chunk.toString();
    expect(prose).toContain(`Run ${run.id} (completed)`);
    expect(prose).toContain('Simulazione generata da IA. Non ha valore legale.');
    expect(prose).toContain(firstAct);
  }
});

test('creates a case through the GUI and completes its simulation', async ({ page, request }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Ho compreso e accetto' }).click();
  await page.getByRole('link', { name: 'Pratiche', exact: true }).click();
  await page.getByRole('button', { name: 'Nuova pratica' }).click();
  await page.getByLabel('Nome (facoltativo)').fill('Pratica live browser');
  await page.getByLabel('Tipo di procedura').selectOption('civil');
  await page.getByLabel('Ruolo', { exact: true }).selectOption('attore');
  await page.getByLabel('Data di inizio del procedimento', { exact: true }).fill('2026-01-15');
  const created = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/v1/cases') && response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Crea pratica', exact: true }).click();
  const response = await created;
  expect(response.status()).toBe(201);
  const caseRecord = (await response.json()).case;
  expect(caseRecord).toMatchObject({
    name: 'Pratica live browser',
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2026-01-15',
  });
  await expect(page).toHaveURL(new RegExp(`/cases/${caseRecord.id}$`));
  await expect(page.getByRole('heading', { name: 'Documenti della pratica' })).toBeVisible();
  await page.reload();
  await expect(page.getByText('Pratica live browser').first()).toBeVisible();
  const token = liveToken();
  const persisted = await request.get(`/api/v1/cases/${caseRecord.id}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(persisted.status()).toBe(200);
  expect((await persisted.json()).case).toMatchObject(caseRecord);

  const gatePointer = process.env.LC_LIVE_GATE_POINTER;
  if (!gatePointer) throw new Error('Live mock gate pointer was not initialized');
  await unlink(await readFile(gatePointer, 'utf8')).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  await page.getByLabel('Classificazione', { exact: true }).selectOption('claim');
  const uploaded = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/cases/${caseRecord.id}/documents/raw`) &&
      response.request().method() === 'POST',
  );
  const evidence = 'Domanda della pratica creata dal browser live.';
  await page.locator('#doc-file').setInputFiles({
    name: 'domanda-browser.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from(evidence),
  });
  expect((await uploaded).status()).toBe(201);
  await expect(page.locator('#panel-documents li')).toContainText('domanda-browser.txt');

  await page.getByRole('tab', { name: 'Dossier' }).click();
  await page.getByLabel(/Capisco che il testo estratto/).check();
  const drafted = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/cases/${caseRecord.id}/dossier/draft`) &&
      response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Crea bozza con IA' }).click();
  const draftResponse = await drafted;
  expect(draftResponse.status()).toBe(200);
  expect(draftResponse.request().postDataJSON()).toMatchObject({
    expected_provider: 'mock',
    expected_base_url: '',
    expected_model: 'mock',
    provider_disclosure_confirmed: true,
  });
  expect((await draftResponse.json()).dossier.facts).toContain(evidence);
  await page.getByRole('button', { name: 'Finalizza dossier' }).click();
  await expect(page.getByRole('button', { name: 'Riapri dossier' })).toBeVisible();

  await page.getByRole('tab', { name: 'Simulazione' }).click();
  await page.getByLabel('Procedura', { exact: true }).selectOption('civil_ordinary');
  await page.getByRole('button', { name: 'Stima costo' }).click();
  await page.getByRole('button', { name: 'Crea esecuzione' }).click();
  await page.getByLabel(/Confermo il costo stimato/).check();
  const launched = page.waitForResponse(
    (response) =>
      /\/runs\/[^/]+\/launch$/.test(response.url()) && response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Avvia esecuzione' }).click();
  const launchResponse = await launched;
  expect(launchResponse.status()).toBe(202);
  const { run } = await launchResponse.json();
  expect(run.case_id).toBe(caseRecord.id);
  await page.getByRole('tab', { name: 'Aula' }).click();
  await page.getByRole('button', { name: 'Trascrizione' }).click();
  const log = page.getByRole('log', { name: 'Trascrizione leggibile' });
  await expect(log.locator('[title="AI-generated"]')).toHaveCount(1, { timeout: 120_000 });
  await writeFile(await readFile(gatePointer, 'utf8'), '');
  const headers = { Authorization: `Bearer ${token}` };
  const runUrl = `/api/v1/runs/${run.id}`;
  await expect
    .poll(
      async () => {
        const response = await request.get(runUrl, { headers });
        expect(response.status()).toBe(200);
        return (await response.json()).run.status;
      },
      { timeout: 120_000 },
    )
    .toBe('completed');
  await page.getByRole('tab', { name: 'Risultati' }).click();
  await expect(page.locator('#outcomes-title').locator('..').locator('article')).toContainText(
    'Accoglimento simulato della domanda.',
  );
  await page.getByRole('tab', { name: 'Analisi' }).click();
  const generated = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/cases/${caseRecord.id}/insights`) &&
      response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Genera analisi' }).click();
  const insightsResponse = await generated;
  expect(insightsResponse.status()).toBe(200);
  expect((await insightsResponse.json()).insights).toMatchObject({
    case_id: caseRecord.id,
    run_ids: [run.id],
  });
  await page.getByRole('tab', { name: 'Risultati' }).click();
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'JSON (.json)' }).click();
  const download = await downloadPromise;
  const stream = await download.createReadStream();
  let content = '';
  for await (const chunk of stream) content += chunk.toString();
  const exported = JSON.parse(content);
  expect(exported.run).toMatchObject({ id: run.id, case_id: caseRecord.id, status: 'completed' });
  expect(exported.outcomes).toEqual([expect.objectContaining({ labelled_simulata: true })]);
  expect(exported.transcript.length).toBeGreaterThan(1);
});

test('real server protects the API and same-origin token', async ({ request }) => {
  const health = await request.get('/api/v1/health');
  expect(health.status()).toBe(200);
  const cases = await request.get('/api/v1/cases');
  expect(cases.status()).toBe(401);
  const key = await liveGuiKey();
  const token = await request.post('/__local-token', {
    headers: { Origin: 'http://example.invalid', 'Sec-Fetch-Site': 'cross-site' },
    data: { key },
  });
  expect(token.status()).toBe(403);
  expect(await token.json()).toMatchObject({ error: { code: 'forbidden_origin' } });
  // Any local process can claim same-origin; without the GUI link's key it gets nothing.
  const local = await request.post('/__local-token', {
    headers: { 'Sec-Fetch-Site': 'same-origin' },
    data: {},
  });
  expect(local.status()).toBe(403);
  // No GET path exists, so no stored credential can fetch the token.
  const replay = await request.get('/__local-token', {
    headers: { 'Sec-Fetch-Site': 'same-origin', Cookie: `lc_gui=${key}` },
  });
  expect(replay.status()).toBe(405);
  expect(replay.headers()['set-cookie']).toBeUndefined();
  const index = await request.get('/');
  expect(index.headers()['x-frame-options']).toBe('DENY');
  expect(index.headers()['content-security-policy']).toContain("frame-ancestors 'none'");
});
