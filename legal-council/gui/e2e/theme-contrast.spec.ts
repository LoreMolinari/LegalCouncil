import { expect, test } from '@playwright/test';
import { mockApi, openConnected } from './support/mock-api';

test('dark theme keeps visible text readable across primary screens', async ({ page }) => {
  await mockApi(page);

  for (const path of ['/', '/cases', '/cases/case-1', '/insights', '/settings']) {
    await openConnected(page, path);
    await expect(page.locator('h1').first()).toBeVisible();
    await expect(page.getByRole('link', { name: 'Thoughtstream on Designmd' })).toHaveAttribute(
      'href',
      'https://designmd.ai/chef/thoughtstream',
    );

    const audit = await page.evaluate(() => {
      const channels = (value: string): number[] =>
        value.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0];
      const luminance = (color: number[]) => {
        const [r, g, b] = color.map((value) => {
          const channel = value / 255;
          return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const contrast = (foreground: number[], background: number[]) => {
        const a = luminance(foreground);
        const b = luminance(background);
        return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      };
      const backdrop = (element: Element) => {
        const ancestors: Element[] = [];
        for (let node: Element | null = element; node; node = node.parentElement) {
          ancestors.unshift(node);
        }
        let background = [17, 17, 15];
        for (const node of ancestors) {
          const values = channels(getComputedStyle(node).backgroundColor);
          const alpha = values.length > 3 ? values[3] : 1;
          background = background.map(
            (channel, index) => values[index] * alpha + channel * (1 - alpha),
          );
        }
        return background;
      };

      const violations: Array<{ text: string; contrast: number; required: number }> = [];
      const textElements = Array.from(document.querySelectorAll('body *')).filter((element) =>
        Array.from(element.childNodes).some(
          (node) => node.nodeType === Node.TEXT_NODE && Boolean(node.textContent?.trim()),
        ),
      );

      for (const element of textElements) {
        if (!element.getClientRects().length) continue;
        const style = getComputedStyle(element);
        const foreground = channels(style.color).slice(0, 3);
        const background = backdrop(element);
        const size = Number.parseFloat(style.fontSize);
        const weight = Number.parseInt(style.fontWeight, 10) || 400;
        const required = size >= 24 || (size >= 18.67 && weight >= 700) ? 3 : 4.5;
        const actual = contrast(foreground, background);
        if (actual < required) {
          violations.push({
            text: (element.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 80),
            contrast: Number(actual.toFixed(2)),
            required,
          });
        }
      }

      for (const element of document.querySelectorAll('input, textarea')) {
        if (!element.getClientRects().length || !element.getAttribute('placeholder')) continue;
        const style = getComputedStyle(element, '::placeholder');
        const actual = contrast(channels(style.color).slice(0, 3), backdrop(element));
        if (actual < 4.5) {
          violations.push({
            text: `placeholder: ${element.getAttribute('placeholder')?.slice(0, 70)}`,
            contrast: Number(actual.toFixed(2)),
            required: 4.5,
          });
        }
      }
      return {
        background: getComputedStyle(document.body).backgroundColor,
        card: getComputedStyle(document.querySelector('.legal-card')!).backgroundColor,
        violations,
      };
    });

    expect(audit.background, `${path} should render the dark palette`).toBe('rgb(17, 17, 15)');
    expect(audit.card, `${path} should separate cards from the page`).toBe('rgb(28, 26, 24)');
    expect(audit.violations, `${path} has low contrast text`).toEqual([]);
  }
});
