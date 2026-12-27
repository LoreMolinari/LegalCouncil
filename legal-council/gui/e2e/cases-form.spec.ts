import { expect, test } from '@playwright/test';
import { mockApi, openConnected } from './support/mock-api';

test.describe('create-case form', () => {
  test('a rejected field is linked to its error text through aria-describedby', async ({
    page,
  }) => {
    await mockApi(page, {
      createCaseError: { message: 'procedure_type must be civil or penal' },
    });
    await openConnected(page, '/cases');
    await page.getByRole('button', { name: /new case|nuova pratica/i }).click();
    await page.locator('#case-start').fill('2026-01-15');
    await page.getByRole('button', { name: /create case|crea pratica/i }).click();

    const procedure = page.locator('#case-procedure');
    await expect(procedure).toHaveAttribute('aria-invalid', 'true');
    await expect(procedure).toHaveAttribute('aria-describedby', 'case-procedure-error');
    await expect(procedure).toHaveAccessibleDescription('procedure_type must be civil or penal');
    // A field the server did not reject is not described by an error.
    await expect(page.locator('#case-role')).not.toHaveAttribute('aria-describedby', /error/);
  });
});
