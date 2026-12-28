import type { Page, Route } from '@playwright/test';
import type {
  Case,
  Dossier,
  RunComparison,
  RunResults,
  RunView,
  SettingsView,
} from '../../src/lib/api';
import { UI_STORAGE_KEY } from '../../src/lib/browser-storage';

/** The bearer token the mocked `/__local-token` hands the page (64 hex characters). */
export const TOKEN = 'ab'.repeat(32);

/** The GUI key the page POSTs to `/__local-token`; the mock accepts only this one. */
export const GUI_KEY = 'e2e-gui-key';

/**
 * Connects the page the way the printed GUI link does: the key sits in this tab's sessionStorage
 * (where src/lib/token.ts keeps it) and POST /__local-token trades it for the token.
 */
export async function mockLocalToken(page: Page): Promise<void> {
  await page.addInitScript(
    (key) => window.sessionStorage.setItem('legal-council.gui-key', key),
    GUI_KEY,
  );
  await page.route('**/__local-token', (route) => {
    const request = route.request();
    const body = request.postDataJSON() as { key?: unknown } | null;
    if (request.method() !== 'POST' || body?.key !== GUI_KEY) {
      return route.fulfill({ status: 403, json: { error: 'forbidden' } });
    }
    return route.fulfill({ json: { token: TOKEN } });
  });
}

export const CASE: Case = {
  id: 'case-1',
  name: 'Causa di prova',
  procedure_type: 'civil',
  role: 'attore',
  proceeding_start_date: '2026-01-15',
  dossier_finalized: false,
  created_at: '2026-10-01T09:00:00Z',
  updated_at: '2026-10-01T09:00:00Z',
};

export function run(id: string, status: RunView['status'] = 'completed'): RunView {
  return {
    id,
    case_id: CASE.id,
    procedure_id: 'civil_ordinary',
    n_runs: 1,
    status,
    created_at: '2026-10-02T10:00:00Z',
    started_at: '2026-10-02T10:01:00Z',
    completed_at: status === 'completed' ? '2026-10-02T10:05:00Z' : null,
    cost_estimate_usd: 1,
    cost_cap_usd: 2,
    error_message: null,
    active_in_this_process: false,
    spend_usd: 0.5,
    seats: [],
  };
}

export interface TranscriptEntry {
  id: string;
  run_id: string;
  sequence: number;
  actor: string;
  seat: string;
  act_type: string;
  content: string;
  is_ai_generated: boolean;
  phase_id: string;
  turn_act: string;
  timestamp: string;
}

export interface ParentRunOptions {
  nRuns?: number;
  status?: RunView['status'];
  spend?: number;
  cap?: number;
  active_in_this_process?: boolean;
  seats?: Array<{ id: string; kind: string; optional: boolean; sub_run_ids: string[] }>;
  acts?: TranscriptEntry[];
}

export interface MockOptions {
  /** Runs the case returns. Default: none. */
  runs?: RunView[];
  /** Delay before the runs list answers, to simulate runs that arrive after first render. */
  runsDelayMs?: number;
  /** Makes POST /cases fail with this validation error. */
  createCaseError?: { message: string };
}

const settings: SettingsView = {
  config: {
    default_provider: 'openai',
    default_model: 'gpt-test',
    litellm_base_url: '',
    cost_cap_multiplier: '1.5',
    global_budget_usd: '50',
  },
  config_sources: {},
  disclaimer_acknowledged: false,
  drafting_model: 'gpt-test',
  litellm_base_url_suggestion: null,
  providers: [{ id: 'openai', key_configured: false, source: 'none' }],
};

const dossier: Dossier = {
  case_id: CASE.id,
  facts: '',
  issues: '',
  timeline: '',
  finalized: false,
  updated_at: '2026-10-01T09:00:00Z',
};

function results(runView: RunView): RunResults {
  return {
    run: runView,
    outcomes: [],
    transcript_count: 0,
    total_spend_usd: runView.spend_usd,
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Pins the UI state the tests rely on (sidebar open, disclaimer acknowledged) and mocks every API
 * route. Call before page.goto().
 */
export async function mockApi(page: Page, options: MockOptions = {}): Promise<void> {
  // The UI language is not read back from storage on load (i18n starts in Italian), so tests
  // match labels in both languages.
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
    if (method === 'GET' && path === '/settings') return ok(settings);
    if (method === 'GET' && path === '/procedures') {
      return ok({ procedures: [{ id: 'civil_ordinary', version: 2, label_it: 'Rito ordinario' }] });
    }
    if (method === 'GET' && path === '/cases') return ok({ cases: [CASE] });
    if (method === 'POST' && path === '/cases') {
      if (options.createCaseError) {
        return route.fulfill({
          status: 400,
          json: {
            error: { code: 'validation_failed', message: options.createCaseError.message },
          },
        });
      }
      return ok({ case: CASE });
    }
    if (method === 'GET' && path === `/cases/${CASE.id}`) return ok({ case: CASE });
    if (method === 'GET' && path === `/cases/${CASE.id}/documents`) return ok({ documents: [] });
    if (method === 'GET' && path === `/cases/${CASE.id}/dossier`) return ok({ dossier });
    if (method === 'GET' && path === `/cases/${CASE.id}/insights`) {
      return route.fulfill({
        status: 404,
        json: { error: { code: 'not_found', message: 'no insights' } },
      });
    }
    if (method === 'GET' && path === `/cases/${CASE.id}/runs`) {
      if (options.runsDelayMs) await sleep(options.runsDelayMs);
      return ok({ runs: options.runs ?? [] });
    }
    if (method === 'GET' && path === '/runs/compare') {
      const left = (options.runs ?? []).find((r) => r.id === searchParams.get('left'));
      const right = (options.runs ?? []).find((r) => r.id === searchParams.get('right'));
      if (!left || !right) return notFound();
      const comparison: RunComparison = { left: results(left), right: results(right) };
      return ok(comparison);
    }
    if (method === 'GET' && path.startsWith('/runs/')) {
      const runId = path.split('/')[2];
      const found = (options.runs ?? []).find((r) => r.id === runId);
      if (!found) return notFound();
      if (path.endsWith('/transcript')) {
        // Check if cursor-based pagination
        const afterParam = searchParams.get('after');
        // Return empty transcript for original mock-api usage (no transcript fixture)
        if (afterParam !== null) {
          return ok({
            entries: [],
            next_after: Number(afterParam),
            total: 0,
            limit: 200,
          });
        }
        return ok({
          entries: [],
          total: 0,
          limit: 200,
          offset: 0,
        });
      }
      if (path.endsWith('/results')) return ok({ results: results(found) });
      return ok({ run: found });
    }
    return notFound();
  });
}

/**
 * Opens `path` once the page has connected. The API token arrives asynchronously, and a data page
 * that mounts before it lands shows "token missing". So the page first loads Settings (which waits
 * for the connection), then moves to `path` inside the app, keeping the in-memory token.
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
