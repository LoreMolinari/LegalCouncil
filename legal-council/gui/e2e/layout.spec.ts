import { expect, test } from '@playwright/test';
import { mockApi, openConnected } from './support/mock-api';

test.describe('navigation semantics', () => {
  test('exposes the current desktop destination as a link', async ({ page }) => {
    await mockApi(page);
    await openConnected(page, '/cases');

    await expect(page.getByRole('link', { name: 'Pratiche' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(page.getByRole('link', { name: 'Dashboard' })).not.toHaveAttribute('aria-current');
  });

  test('opens a named mobile menu and follows a navigation link with the keyboard', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await mockApi(page);
    await openConnected(page, '/');

    await page.getByRole('button', { name: 'Apri il menu' }).click();
    const dialog = page.getByRole('dialog', { name: 'Consiglio Legale' });
    await expect(dialog).toBeVisible();
    const casesLink = dialog.getByRole('link', { name: 'Pratiche' });
    await casesLink.focus();
    await page.keyboard.press('Enter');

    await expect(page.getByRole('heading', { name: 'Pratiche' })).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });
});

test.describe('sidebar', () => {
  test('collapsing the sidebar closes the gap to the content', async ({ page }) => {
    await mockApi(page);
    await openConnected(page, '/');

    const sidebar = page.locator('aside');
    const main = page.locator('main');
    // w-64 and lg:ml-64 are 16rem (256px) at the desktop breakpoint.
    await expect(sidebar).toHaveClass(/\bw-64\b/);
    await expect(main).toHaveCSS('margin-left', '256px');

    await sidebar.getByRole('button', { name: /sidebar|barra laterale/i }).click();

    // w-16 and lg:ml-16 are 4rem (64px): the content follows the sidebar instead of keeping its width.
    await expect(sidebar).toHaveClass(/\bw-16\b/);
    await expect(main).toHaveCSS('margin-left', '64px');
  });
});
