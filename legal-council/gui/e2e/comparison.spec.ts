import { expect, test } from '@playwright/test';
import { CASE, mockApi, openConnected, run } from './support/mock-api';

test.describe('cross-run comparison', () => {
  test('run selects fill and Compare enables when the runs arrive after the page opens', async ({
    page,
  }) => {
    const older = run('run-older-0001');
    const newer = run('run-newer-0002');
    // The runs list answers late, so the comparison tab first renders with no runs.
    await mockApi(page, { runs: [older, newer], runsDelayMs: 800 });
    await openConnected(page, `/cases/${CASE.id}?tab=comparison`);

    const left = page.locator('#cmp-left');
    const right = page.locator('#cmp-right');
    await expect(left).toHaveValue(newer.id);
    await expect(right).toHaveValue(older.id);
    await expect(page.getByRole('button', { name: /^(compare|confronta)$/i })).toBeEnabled();
  });

  test('only displays results for the selected pair', async ({ page }) => {
    const a = run('run-a');
    const b = run('run-b');
    const c = run('run-c');
    await mockApi(page, { runs: [a, b, c] });
    await openConnected(page, `/cases/${CASE.id}?tab=comparison`);
    const compare = page.getByRole('button', { name: /^(compare|confronta)$/i });
    const summaries = page.locator('section[aria-label]').filter({ has: page.locator('dl') });
    await compare.click();
    await expect(summaries).toHaveCount(2);

    await page.locator('#cmp-left').selectOption(c.id);
    await expect(summaries).toHaveCount(0);

    await compare.click();
    await expect(summaries).toHaveCount(2);
  });
});
