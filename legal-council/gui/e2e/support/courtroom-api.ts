import type { Page, Route } from '@playwright/test';
import type { RunView, TranscriptEntry } from '../../src/lib/api';
import { UI_STORAGE_KEY } from '../../src/lib/browser-storage';
import { CASE, mockLocalToken, TOKEN } from './mock-api';

export { TOKEN };

export interface CourtroomFixture {
  /** Run views returned by GET /cases/:id/runs and GET /runs/:runId. */
  runs: RunView[];
  /** Transcript entries returned by GET /runs/:runId/transcript. */
  transcript: TranscriptEntry[];
}

function buildFixture(options: {
  nRuns?: number;
  status?: RunView['status'];
  spend?: number;
  cap?: number;
  active?: boolean;
  seats?: RunView['seats'];
  acts?: TranscriptEntry[];
}): CourtroomFixture {
  const nRuns = options.nRuns ?? 2;
  const status = options.status ?? 'completed';
  const spend = options.spend ?? 3.5;
  const cap = options.cap ?? 10;
  const active = options.active ?? true;
  const subRunIds = Array.from({ length: nRuns }, (_, i) => `run-room-${i + 1}`);

  const runView: RunView = {
    id: 'run-room',
    case_id: 'case-1',
    procedure_id: 'civil_ordinary',
    n_runs: nRuns,
    status,
    created_at: '2026-10-02T10:00:00Z',
    started_at: '2026-10-02T10:01:00Z',
    completed_at: status === 'completed' ? '2026-10-02T10:05:00Z' : null,
    cost_estimate_usd: 5,
    cost_cap_usd: cap,
    error_message: null,
    active_in_this_process: active,
    spend_usd: spend,
    seats: options.seats ?? [
      { id: 'giudice', kind: 'judge', optional: false, sub_run_ids: subRunIds },
      { id: 'attore', kind: 'party_counsel', optional: false, sub_run_ids: subRunIds },
      { id: 'convenuto', kind: 'party_counsel', optional: false, sub_run_ids: subRunIds },
    ],
  };

  const defaultActs: TranscriptEntry[] = [
    {
      id: 'e1',
      run_id: subRunIds[0],
      sequence: 1,
      actor: 'giudice',
      seat: 'giudice',
      act_type: 'written',
      content: 'Apre la seduta.',
      is_ai_generated: true,
      phase_id: 'udienza',
      turn_act: 'apertura',
      timestamp: '2026-10-02T10:02:00Z',
    },
    {
      id: 'e2',
      run_id: subRunIds[0],
      sequence: 2,
      actor: 'attore',
      seat: 'attore',
      act_type: 'written',
      content: 'Presenta le proprie ragioni.',
      is_ai_generated: true,
      phase_id: 'udienza',
      turn_act: 'arringa',
      timestamp: '2026-10-02T10:03:00Z',
    },
  ];

  return {
    runs: [runView],
    transcript: options.acts ?? defaultActs,
  };
}

/**
 * Sets up all route mocks including courtroom-specific transcript entries.
 * Call before page.goto().
 */
export async function mockCourtroom(page: Page, fixture: CourtroomFixture): Promise<void> {
  await page.addInitScript(
    ([key, state]) => window.localStorage.setItem(key, JSON.stringify({ state, version: 1 })),
    [UI_STORAGE_KEY, { sidebarOpen: true, disclaimerAcknowledged: true }] as const,
  );

  await mockLocalToken(page);

  await page.route('**/api/v1/**', async (route: Route) => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    const path = pathname.replace(/^\/api\/v1/, '');
    const method = request.method();
    const ok = (json: unknown) => route.fulfill({ json });
    const notFound = () =>
      route.fulfill({
        status: 404,
        json: { error: { code: 'not_found', message: `no route ${method} ${path}` } },
      });

    if (method === 'GET' && path === '/health') {
      return ok({ status: 'ok', api_version: 'v1', schema_version: 1, version: '0.0.0-e2e' });
    }
    if (method === 'GET' && path === '/settings') {
      return ok({
        config: {
          default_provider: 'openai',
          default_model: 'gpt-test',
          litellm_base_url: '',
          cost_cap_multiplier: '1.5',
          global_budget_usd: '50',
        },
        config_sources: {},
        disclaimer_acknowledged: false,
        providers: [{ id: 'openai', key_configured: false, source: 'none' }],
      });
    }
    if (method === 'GET' && path === '/procedures') {
      return ok({ procedures: [{ id: 'civil_ordinary', version: 2, label_it: 'Rito ordinario' }] });
    }
    if (method === 'GET' && path === '/cases') return ok({ cases: [{ id: 'case-1' }] });
    if (method === 'GET' && path === '/cases/case-1') return ok({ case: CASE });
    if (method === 'GET' && path === '/cases/case-1/documents') return ok({ documents: [] });
    if (method === 'GET' && path === '/cases/case-1/dossier')
      return ok({ dossier: { case_id: 'case-1' } });
    if (method === 'GET' && path === '/cases/case-1/insights') {
      return route.fulfill({
        status: 404,
        json: { error: { code: 'not_found', message: 'no insights' } },
      });
    }
    if (method === 'GET' && path === '/cases/case-1/runs') {
      return ok({ runs: fixture.runs });
    }
    if (method === 'GET' && path === '/runs/compare') return notFound();
    if (method === 'GET' && path.startsWith('/runs/')) {
      const runId = path.split('/')[2];
      if (path.endsWith('/transcript')) {
        const allEntries = fixture.transcript.filter((e) =>
          e.run_id.startsWith(runId.split('-')[0]),
        );
        const afterParam = searchParams.get('after');
        if (afterParam !== null) {
          const after = Number(afterParam);
          const filtered = allEntries.filter((e) => Number(e.id.replace('e', '')) > after);
          return ok({
            entries: filtered,
            next_after: filtered.length > 0 ? Number(filtered.at(-1)!.id.replace('e', '')) : after,
            total: allEntries.length,
            limit: 200,
          });
        }
        return ok({
          entries: allEntries,
          total: allEntries.length,
          limit: 200,
          offset: 0,
        });
      }
      if (path.endsWith('/results')) return notFound();
      const found = fixture.runs.find((r) => r.id === runId);
      return found ? ok({ run: found }) : notFound();
    }
    return notFound();
  });
}

/**
 * Opens `path` once the page has connected, just like mock-api's openConnected.
 */
export async function openConnected(page: Page, path: string): Promise<void> {
  const connected = page.waitForResponse((r) => r.url().endsWith('/api/v1/settings') && r.ok());
  await page.goto('/settings');
  await connected;
  await page.evaluate((target) => {
    window.history.pushState({}, '', target);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, path);
}

export { buildFixture };
