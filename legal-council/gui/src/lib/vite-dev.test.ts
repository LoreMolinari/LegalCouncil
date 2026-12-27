import { createServer as createHttpServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, type ViteDevServer } from 'vite';
import { expect, it, vi } from 'vitest';

it('serves the GUI without forwarding API requests or handing out tokens', async () => {
  const home = await mkdtemp(join(tmpdir(), 'lc-vite-dev-'));
  const forwarded: string[] = [];
  const upstream = createHttpServer((req, res) => {
    forwarded.push(req.url ?? '');
    res.end('fixture');
  });
  let vite: ViteDevServer | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      upstream.once('error', reject);
      upstream.listen(0, '127.0.0.1', resolve);
    });
    const upstreamAddress = upstream.address();
    if (!upstreamAddress || typeof upstreamAddress === 'string')
      throw new Error('No upstream port');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('LC_API_PORT', String(upstreamAddress.port));
    const root = fileURLToPath(new URL('../../', import.meta.url));
    vite = await createServer({
      root,
      configFile: join(root, 'vite.config.ts'),
      envFile: false,
      cacheDir: join(home, 'vite-cache'),
      server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
      logLevel: 'silent',
    });
    await vite.listen();
    const viteAddress = vite.httpServer?.address();
    if (!viteAddress || typeof viteAddress === 'string') throw new Error('No Vite port');
    const base = `http://127.0.0.1:${viteAddress.port}`;

    const page = await fetch(base);
    expect(page.status).toBe(200);
    expect(page.headers.get('x-frame-options')).toBe('DENY');
    expect(await page.text()).toContain('id="root"');

    const api = await fetch(`${base}/api/v1/health`, { headers: { Accept: 'application/json' } });
    expect(api.status).toBe(404);
    expect(forwarded).toEqual([]);

    const token = await fetch(`${base}/__local-token`, { method: 'POST', body: '{}' });
    expect(token.status).toBe(404);
  } finally {
    await vite?.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
}, 15_000);
