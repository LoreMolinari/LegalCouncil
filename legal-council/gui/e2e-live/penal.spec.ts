import { expect, liveToken, test } from './fixtures';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

test('penal demo preserves document attribution and produces a simulated result', async ({
  page,
  request,
}) => {
  const gateDir = process.env.LC_LIVE_GATE_DIR;
  const gatePointer = process.env.LC_LIVE_GATE_POINTER;
  if (!gateDir || !gatePointer) throw new Error('Live mock gate directory was not initialized');
  const home = await readFile(resolve(gateDir, 'home'), 'utf8');
  execFileSync(
    process.execPath,
    [resolve(root, 'dist/cli/index.js'), '--yes', 'demo', 'seed', '--case', 'penal'],
    { cwd: root, env: { ...process.env, HOME: home }, timeout: 120_000 },
  );

  const headers = { Authorization: `Bearer ${liveToken(home)}` };
  const casesResponse = await request.get('/api/v1/cases', { headers });
  expect(casesResponse.status()).toBe(200);
  const penalCase = (await casesResponse.json()).cases.find(
    (caseRecord: { procedure_type: string }) => caseRecord.procedure_type === 'penal',
  );
  expect(penalCase).toMatchObject({ procedure_type: 'penal', role: 'difesa' });

  await page.goto(`/cases/${penalCase.id}`);
  await page.getByRole('button', { name: 'Ho compreso e accetto' }).click();
  const prosecution = page.locator('#panel-documents li').filter({
    hasText: '07-attacco-pubblico-frode.txt',
  });
  const defence = page.locator('#panel-documents li').filter({
    hasText: '09-difesa-penal-frode.txt',
  });
  await expect(prosecution).toContainText('Pubblico ministero · Domanda');
  await expect(defence).toContainText('Difesa · Difesa');

  await page.getByRole('tab', { name: 'Dossier' }).click();
  await page.getByRole('button', { name: 'Riapri dossier' }).click();
  await page.getByRole('tab', { name: 'Documenti' }).click();
  await prosecution.getByRole('button', { name: /Modifica parte o classificazione/ }).click();
  await expect(prosecution.getByLabel('Parte', { exact: true })).toHaveValue('pm');
  await prosecution.getByLabel('Classificazione', { exact: true }).selectOption('evidence');
  const updated = page.waitForResponse(
    (response) =>
      /\/documents\/[^/]+$/.test(response.url()) && response.request().method() === 'PATCH',
  );
  await prosecution.getByRole('button', { name: 'Salva modifiche' }).click();
  const updateResponse = await updated;
  expect(updateResponse.status()).toBe(200);
  expect((await updateResponse.json()).document).toMatchObject({
    side: 'pm',
    classification: 'evidence',
  });
  await expect(prosecution).toContainText('Pubblico ministero · Prova');

  await page.getByLabel('Parte', { exact: true }).selectOption('difesa');
  await page.getByLabel('Classificazione', { exact: true }).selectOption('defense');
  const uploaded = page.waitForResponse(
    (response) =>
      response.url().endsWith('/documents/raw') && response.request().method() === 'POST',
  );
  await page.locator('#doc-file').setInputFiles({
    name: 'difesa-live.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Memoria difensiva di verifica.'),
  });
  const uploadResponse = await uploaded;
  expect(uploadResponse.status()).toBe(201);
  expect((await uploadResponse.json()).document).toMatchObject({
    side: 'difesa',
    classification: 'defense',
  });
  const uploadedRow = page.locator('#panel-documents li').filter({ hasText: 'difesa-live.txt' });
  await expect(uploadedRow).toContainText('Difesa · Difesa');
  await page.reload();
  await expect(prosecution).toContainText('Pubblico ministero · Prova');
  await expect(uploadedRow).toContainText('Difesa · Difesa');

  await page.getByRole('tab', { name: 'Dossier' }).click();
  await page.getByLabel(/Capisco che il testo estratto/).check();
  const drafted = page.waitForResponse(
    (response) =>
      response.url().includes('/dossier/draft') && response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Crea bozza con IA' }).click();
  const draftResponse = await drafted;
  expect(draftResponse.status()).toBe(200);
  expect((await draftResponse.json()).dossier.facts).toContain('Memoria difensiva di verifica.');
  await page.getByRole('button', { name: 'Finalizza dossier' }).click();
  await expect(page.getByRole('button', { name: 'Riapri dossier' })).toBeVisible();

  await page.getByRole('tab', { name: 'Simulazione' }).click();
  await page.getByLabel('Procedura', { exact: true }).selectOption('penal_dibattimento');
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
  expect(run.procedure_id).toBe('penal_dibattimento');
  await writeFile(await readFile(gatePointer, 'utf8'), '');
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

  const resultsResponse = await request.get(`${runUrl}/results`, { headers });
  expect(resultsResponse.status()).toBe(200);
  const { results } = await resultsResponse.json();
  expect(results.outcomes).toEqual([
    expect.objectContaining({
      labelled_simulata: true,
      dispositivo: expect.stringContaining("Assoluzione simulata dell'imputato."),
    }),
  ]);
  await page.getByRole('tab', { name: 'Risultati' }).click();
  await expect(page.locator('#outcomes-title').locator('..').locator('article')).toContainText(
    "Assoluzione simulata dell'imputato.",
  );
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'JSON (.json)' }).click();
  const download = await downloadPromise;
  const stream = await download.createReadStream();
  let content = '';
  for await (const chunk of stream) content += chunk.toString();
  const exported = JSON.parse(content);
  expect(exported.run).toMatchObject({ id: run.id, procedure_id: 'penal_dibattimento' });
  expect(exported.outcomes).toEqual(results.outcomes);
});
