import { expect, test } from '@playwright/test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { guardBrowserNetwork } from './browser-network';
import { liveToken } from './fixtures';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const cli = resolve(root, 'dist/cli/index.js');

for (const interrupted of [true, false]) {
  test(
    interrupted
      ? 'an interrupted real-server run survives restart without offering resume'
      : 'a completed real-server run retains results, insights and export after restart',
    async ({ browser }) => {
      const home = await mkdtemp(resolve(tmpdir(), 'legal-council-restart-'));
      const env = { ...process.env, HOME: home };
      for (const key of Object.keys(env)) {
        if (
          key.startsWith('LC_CONFIG_') ||
          [
            'LC_MOCK_FAIL_AT',
            'LC_MOCK_TEST_GATE',
            'LC_MOCK_INTERRUPT_AFTER_TURN',
            'LEGAL_COUNCIL_MODEL',
            'OPENAI_API_KEY',
            'ANTHROPIC_API_KEY',
            'LITELLM_API_KEY',
          ].includes(key)
        ) {
          delete env[key];
        }
      }
      // The mock test gate is honoured only under NODE_ENV=test.
      env.NODE_ENV = 'test';
      env.LC_MOCK_TEST_GATE = resolve(home, 'unreleased-gate');

      let server: ChildProcess | undefined;
      let output = '';
      // The GUI link the server printed last. A restarted server is a new origin, so the page
      // needs the link's #key again there.
      let guiLink = '';
      const startServer = async () => {
        const child = spawn(
          process.execPath,
          [cli, '--yes', 'serve', '--gui', '--host', '127.0.0.1', '--port', '0'],
          { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] },
        );
        server = child;
        let startup = '';
        child.stderr?.on('data', (chunk) => {
          output += chunk.toString();
        });
        const origin = await new Promise<string>((resolveOrigin, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`Server startup timed out: ${output}`)),
            30_000,
          );
          child.stdout?.on('data', (chunk) => {
            const text = chunk.toString();
            output += text;
            startup += text;
            const match = startup.match(
              /Legal Council GUI: (http:\/\/127\.0\.0\.1:\d+)\/#key=[0-9a-f]{64}\n/,
            );
            if (match) {
              clearTimeout(timer);
              guiLink = match[0].slice('Legal Council GUI: '.length).trim();
              resolveOrigin(match[1]);
            }
          });
          child.once('error', reject);
          child.once('exit', (code, signal) => {
            clearTimeout(timer);
            reject(new Error(`Server exited during startup (${code ?? signal}): ${output}`));
          });
        });
        return origin;
      };
      const stopServer = async () => {
        if (!server || server.exitCode !== null || server.signalCode !== null) return;
        const child = server;
        const exited = new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
        child.kill('SIGKILL');
        await exited;
        server = undefined;
      };

      try {
        execFileSync(
          process.execPath,
          [cli, '--yes', 'config', 'set', 'default_provider', 'mock'],
          {
            cwd: root,
            env,
            timeout: 120_000,
          },
        );
        execFileSync(process.execPath, [cli, '--yes', 'demo', 'seed', '--case', 'civil'], {
          cwd: root,
          env,
          timeout: 120_000,
        });
        const origin = await startServer();
        const context = await browser.newContext({ serviceWorkers: 'block' });
        const blocked = await guardBrowserNetwork(context);
        try {
          const page = await context.newPage();
          await page.goto(guiLink);
          await expect(page).toHaveURL(`${origin}/`);
          await page.getByRole('button', { name: 'Ho compreso e accetto' }).click();
          const recent = page.getByRole('heading', { name: 'Pratiche recenti' }).locator('..');
          await recent.locator('li button').click();
          await page.getByRole('tab', { name: 'Simulazione' }).click();
          await page.getByRole('button', { name: 'Stima costo' }).click();
          await page.getByRole('button', { name: 'Crea esecuzione' }).click();
          await page.getByLabel(/Confermo il costo stimato/).check();
          const launched = page.waitForResponse(
            (response) =>
              /\/runs\/[^/]+\/launch$/.test(response.url()) &&
              response.request().method() === 'POST',
          );
          await page.getByRole('button', { name: 'Avvia esecuzione' }).click();
          const launchResponse = await launched;
          expect(launchResponse.status()).toBe(202);
          const { run } = await launchResponse.json();
          const runUrl = `/api/v1/runs/${run.id}`;
          const headers = { Authorization: `Bearer ${liveToken(home)}` };
          const readRun = async (base: string) => {
            const response = await page.request.get(`${base}${runUrl}`, { headers });
            expect(response.status()).toBe(200);
            return (await response.json()).run;
          };
          const readTranscript = async (base: string) => {
            const response = await page.request.get(
              `${base}${runUrl}/transcript?after=0&limit=200`,
              {
                headers,
              },
            );
            expect(response.status()).toBe(200);
            return (await response.json()).entries;
          };

          await page.getByRole('tab', { name: 'Aula' }).click();
          await page.getByRole('button', { name: 'Trascrizione' }).click();
          const log = page.getByRole('log', { name: 'Trascrizione leggibile' });
          await expect(log.locator('[title="AI-generated"]')).toHaveCount(1, { timeout: 120_000 });
          expect(await readRun(origin)).toMatchObject({
            status: 'running',
            active_in_this_process: true,
          });
          const before = await readTranscript(origin);
          expect(before).toHaveLength(1);
          expect(before[0]).toMatchObject({
            run_id: `${run.id}-1`,
            is_ai_generated: true,
            content: expect.stringContaining('Atto simulato:'),
          });
          const readReservation = () => {
            const db = new Database(resolve(home, '.legal-council/legal-council.db'), {
              readonly: true,
            });
            try {
              return db
                .prepare(
                  `SELECT runs.status, runs.parent_run_id, runs.cost_cap_usd, strict_v2_roots.full_cap
                   FROM runs JOIN strict_v2_roots ON strict_v2_roots.root_id = runs.id
                   WHERE runs.id = ?`,
                )
                .get(run.id);
            } finally {
              db.close();
            }
          };

          if (!interrupted) {
            await writeFile(env.LC_MOCK_TEST_GATE, '');
            await expect
              .poll(async () => (await readRun(origin)).status, { timeout: 120_000 })
              .toBe('completed');
            const completedTranscript = await readTranscript(origin);
            expect(completedTranscript.length).toBeGreaterThan(1);
            const resultsResponse = await page.request.get(`${origin}${runUrl}/results`, {
              headers,
            });
            expect(resultsResponse.status()).toBe(200);
            const results = (await resultsResponse.json()).results;
            expect(results.outcomes).toEqual(
              expect.arrayContaining([expect.objectContaining({ labelled_simulata: true })]),
            );
            expect(results.transcript_count).toBe(completedTranscript.length);
            const insightsResponse = await page.request.post(
              `${origin}/api/v1/cases/${run.case_id}/insights`,
              { headers: { ...headers, 'Content-Type': 'application/json' }, data: {} },
            );
            expect(insightsResponse.status()).toBe(200);
            const insights = (await insightsResponse.json()).insights;
            expect(insights.run_ids).toContain(run.id);
            const exportResponse = await page.request.get(`${origin}${runUrl}/export?format=json`, {
              headers,
            });
            expect(exportResponse.status()).toBe(200);
            const exported = await exportResponse.json();
            expect(exported.transcript).toEqual(completedTranscript);
            expect(exported.outcomes).toEqual(results.outcomes);

            await stopServer();
            const restarted = await startServer();
            expect(await readRun(restarted)).toMatchObject({
              id: run.id,
              status: 'completed',
              active_in_this_process: false,
            });
            expect(await readTranscript(restarted)).toEqual(completedTranscript);
            const persistedResults = await page.request.get(`${restarted}${runUrl}/results`, {
              headers,
            });
            expect(persistedResults.status()).toBe(200);
            expect((await persistedResults.json()).results).toEqual(results);
            const persistedInsights = await page.request.get(
              `${restarted}/api/v1/cases/${run.case_id}/insights`,
              { headers },
            );
            expect(persistedInsights.status()).toBe(200);
            expect((await persistedInsights.json()).insights).toEqual(insights);
            const persistedExport = await page.request.get(
              `${restarted}${runUrl}/export?format=json`,
              {
                headers,
              },
            );
            expect(persistedExport.status()).toBe(200);
            expect(await persistedExport.json()).toEqual(exported);
            await page.goto(
              `${restarted}/cases/${run.case_id}?tab=simulation${new URL(guiLink).hash}`,
            );
            await page.getByRole('button', { name: 'Ho compreso e accetto' }).click();
            await page.getByRole('tab', { name: 'Risultati' }).click();
            await expect(page.getByRole('heading', { name: 'Esiti simulati' })).toBeVisible();
            await expect(
              page.locator('#outcomes-title').locator('..').locator('article'),
            ).toContainText(results.outcomes[0].dispositivo);
            return;
          }

          const reservation = readReservation();
          expect(run.cost_cap_usd).toBeGreaterThan(0);
          expect(reservation).toEqual({
            status: 'running',
            parent_run_id: null,
            cost_cap_usd: run.cost_cap_usd,
            full_cap: run.cost_cap_usd,
          });
          await stopServer();
          const restarted = await startServer();
          const recovered = await readRun(restarted);
          expect(recovered).toMatchObject({
            id: run.id,
            status: 'running',
            active_in_this_process: false,
            error_message: null,
            cost_cap_usd: run.cost_cap_usd,
          });
          expect(readReservation()).toEqual(reservation);
          expect(await readTranscript(restarted)).toEqual(before);
          const preview = await page.request.get(`${restarted}${runUrl}/resume-preview`, {
            headers,
          });
          expect(preview.status()).toBe(404);

          let resumeRequests = 0;
          page.on('request', (request) => {
            if (request.method() === 'POST' && request.url().endsWith(`${runUrl}/resume`)) {
              resumeRequests += 1;
            }
          });
          await page.goto(
            `${restarted}/cases/${run.case_id}?tab=simulation${new URL(guiLink).hash}`,
          );
          await page.getByRole('button', { name: 'Ho compreso e accetto' }).click();
          await expect(page.getByText('In esecuzione').first()).toBeVisible();
          await expect(page.getByRole('button', { name: 'Interrompi esecuzione' })).toBeDisabled();
          await expect(
            page.getByText(
              'Questa esecuzione non è in corso in questo processo del server, quindi non può essere interrotta da qui.',
            ),
          ).toBeVisible();
          await expect(page.getByRole('button', { name: 'Riprendi esecuzione' })).toHaveCount(0);
          await expect(page.getByRole('list', { name: 'Trascrizione' })).toContainText(
            before[0].content,
          );
          await page.getByRole('tab', { name: 'Aula' }).click();
          await page.getByRole('button', { name: 'Trascrizione' }).click();
          await expect(log.locator('[title="AI-generated"]')).toHaveCount(1);
          await expect(log).toContainText(before[0].content.split('\n')[0]);
          expect(resumeRequests).toBe(0);

          const stop = await page.request.post(`${restarted}${runUrl}/stop`, {
            headers,
            data: {},
          });
          expect(stop.status()).toBe(409);
          const approval = {
            protocol_version: 1,
            run_id: run.id,
            request_id: 'live-restart-refusal',
            preview_token: 'unavailable',
            approved_cap_usd: run.cost_cap_usd,
            confirm_cost: true,
            acknowledge_uncertain_charges: true,
          };
          const refused = await page.request.post(`${restarted}${runUrl}/resume`, {
            headers,
            data: approval,
          });
          expect(refused.status()).toBe(404);
          expect(await readRun(restarted)).toMatchObject({
            id: run.id,
            status: 'running',
            active_in_this_process: false,
            cost_cap_usd: run.cost_cap_usd,
          });
          expect(readReservation()).toEqual(reservation);
          expect(await readTranscript(restarted)).toEqual(before);
        } finally {
          await context.close();
          expect(blocked).toEqual([]);
        }
      } finally {
        await stopServer();
        await rm(home, { recursive: true, force: true });
      }
    },
  );
}
