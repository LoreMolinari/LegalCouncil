import { expect, test } from '@playwright/test';
import { guardBrowserNetwork } from './browser-network';

test('browser guard allows the local server and blocks external HTTP and WebSocket requests', async ({
  browser,
  baseURL,
}) => {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  try {
    const blocked = await guardBrowserNetwork(context);
    const page = await context.newPage();
    const response = await page.goto(`${baseURL}/api/v1/health`);
    expect(response?.status()).toBe(200);
    const result = await page.evaluate(async () => {
      const http = await fetch('http://198.51.100.1/blocked').then(
        () => 'unexpected success',
        () => 'blocked',
      );
      const websocket = await new Promise<string>((resolve) => {
        const socket = new WebSocket('ws://198.51.100.1/blocked');
        socket.onopen = () => resolve('unexpected success');
        socket.onclose = () => resolve('blocked');
        socket.onerror = () => resolve('blocked');
      });
      return { http, websocket };
    });
    expect(result).toEqual({ http: 'blocked', websocket: 'blocked' });
    expect(blocked).toEqual(['http://198.51.100.1/blocked', 'ws://198.51.100.1/blocked']);
  } finally {
    await context.close();
  }
});
