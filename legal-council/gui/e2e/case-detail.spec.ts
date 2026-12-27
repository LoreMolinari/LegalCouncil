import { expect, test } from '@playwright/test';
import { CASE, mockApi, openConnected, run } from './support/mock-api';

test('a loaded case shows its tabs and Italian dossier', async ({ page }) => {
  await mockApi(page);
  await openConnected(page, `/cases/${CASE.id}`);

  await expect(page.getByRole('heading', { name: CASE.name! })).toBeVisible();
  await page.getByRole('tab', { name: /dossier/i }).click();
  await expect(page.getByRole('heading', { name: 'Dossier della pratica' })).toBeVisible();
});

test('case deletion shows database-preservation guidance from the API', async ({ page }) => {
  await mockApi(page);
  const message = 'Preserve the existing database and start with a fresh database.';
  await page.route(`**/api/v1/cases/${CASE.id}`, (route) =>
    route.request().method() !== 'DELETE'
      ? route.fallback()
      : route.fulfill({ status: 409, json: { error: { code: 'precondition_failed', message } } }),
  );
  await openConnected(page, `/cases/${CASE.id}`);
  const deleteLabel = /^(delete case|elimina pratica)$/i;
  await page.getByRole('button', { name: deleteLabel }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: deleteLabel }).click();
  await expect(dialog.getByText(message)).toBeVisible();
});

test('a pending run shows the courtroom waiting state without crashing', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await mockApi(page, { runs: [run('run-pending', 'pending')] });
  await openConnected(page, `/cases/${CASE.id}?tab=courtroom`);

  await expect(page.getByRole('heading', { name: 'Aula simulata' })).toBeVisible();
  await expect(page.getByText("In attesa dell'avvio della procedura…")).toBeVisible();
  expect(errors).toEqual([]);
});
