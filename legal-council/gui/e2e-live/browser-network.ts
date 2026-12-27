import type { BrowserContext } from '@playwright/test';

export async function guardBrowserNetwork(context: BrowserContext): Promise<string[]> {
  const blocked: string[] = [];
  const external = (address: string) => {
    const hostname = new URL(address).hostname;
    return hostname !== '127.0.0.1' && hostname !== '[::1]' && hostname !== 'localhost';
  };

  await context.route('**/*', async (route) => {
    const address = route.request().url();
    if (external(address)) {
      blocked.push(address);
      await route.abort('blockedbyclient');
    } else {
      await route.continue();
    }
  });
  await context.routeWebSocket(/.*/, async (socket) => {
    if (external(socket.url())) {
      blocked.push(socket.url());
      await socket.close({ code: 1008, reason: 'External network forbidden' });
    } else {
      socket.connectToServer();
    }
  });
  return blocked;
}
