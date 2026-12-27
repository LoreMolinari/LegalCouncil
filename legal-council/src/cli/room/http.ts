/**
 * HTTP API client for `lc room`.
 *
 * `lc room` is an authenticated HTTP client of `lc serve`. It never opens SQLite
 * or owns an orchestrator. This is a documented exception to the convention that
 * CLI commands call services directly.
 */

import { isLoopbackHost } from '../../api/server.js';
import { readApiToken } from '../../api/auth.js';
import { proveServer, sendProven } from './proven-connection.js';

export { ServerUnverifiedError } from './proven-connection.js';

/** Default loopback address and port used by `lc serve`. */
export const DEFAULT_API_HOST = '127.0.0.1';
export const DEFAULT_API_PORT = '7411';

/** A run as returned by the API (`docs/api-v1.md`). */
export interface RunView {
  id: string;
  status: string;
  active_in_this_process: boolean;
  cost_cap_usd: number;
  spend_usd: number;
  cost_estimate_usd: number;
  n_runs: number;
  seats: Array<{ id: string; kind: string; optional: boolean; sub_run_ids: string[] }>;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
}

/** A transcript entry as returned by the API (`docs/api-v1.md`). */
export interface TranscriptEntry {
  id: string;
  run_id: string;
  sequence: number;
  actor: string;
  act_type: string;
  content: string;
  is_ai_generated: boolean;
  phase_id: string;
  turn_act: string;
  timestamp: string;
  seat: string;
}

/** The live (cursor) transcript feed. */
export interface TranscriptFeed {
  entries: TranscriptEntry[];
  total: number;
  limit: number;
  next_after: number;
}

export interface CaseView {
  id: string;
  dossier_finalized: boolean;
  procedure_type: string;
  role: string;
}

export interface CostEstimate {
  cost_estimate_usd: number;
  cost_per_run_usd: number;
  suggested_cap_usd: number;
  n_runs: number;
  breakdown: Array<{ role: string; cost_usd: number; turns: number }>;
  priced_model: string | null;
}

export interface ProcedureEntry {
  id: string;
  version: number;
  label_it: string;
}

/** An API response that was not OK. Carries the HTTP status code. */
export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

/** Compose the loopback base URL from host and port. */
function apiBaseUrl(host: string, port: string): string {
  return `http://${host}:${port}`;
}

/**
 * Confirm the server is reachable and holds `token`, before the token is sent anywhere. Another
 * local user can listen on the port while `lc serve` is down; it cannot answer the challenge, and
 * it cannot borrow the real server's answer by redirect or relay, because the proof names the
 * address and port the real server was reached on. Returns the base URL pinned to that address,
 * so later requests cannot resolve `localhost` to another listener. Every later request proves
 * the server again on each new connection (`proven-connection.ts`).
 */
export async function verifyServer(baseUrl: string, token: string): Promise<string> {
  const { address, port } = await proveServer(baseUrl, token);
  return apiBaseUrl(address.includes(':') ? `[${address}]` : address, String(port));
}

/** Read the bearer token from the file the server wrote. */
export function readToken(): string {
  return readApiToken();
}

function authHeader(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

/** One API request: method, query string and optional JSON body. */
interface ApiRequest {
  method?: 'GET' | 'POST';
  query?: Record<string, string>;
  body?: unknown;
}

async function apiFetch<T>(
  baseUrl: string,
  path: string,
  token: string,
  init: ApiRequest = {},
): Promise<T> {
  const qs = init.query ? '?' + new URLSearchParams(init.query).toString() : '';
  const res = await sendProven(baseUrl, token, {
    method: init.method ?? 'GET',
    path: `/api/v1/${path.replace(/^\//, '')}${qs}`,
    headers: {
      ...authHeader(token),
      Accept: 'application/json',
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  let body: unknown = null;
  try {
    body = JSON.parse(res.text);
  } catch {
    // Not JSON: an error answer keeps the status as its detail; a success answer is refused below.
  }
  if (res.status < 200 || res.status >= 300) {
    let detail = `HTTP ${res.status}`;
    if (body && typeof body === 'object' && 'error' in body) {
      const e = (body as { error?: { message?: string } }).error;
      if (typeof e?.message === 'string') detail = e.message;
    }
    throw new ApiError(res.status, detail);
  }
  if (body === null) throw new Error('The server answered with a body that is not JSON.');
  return body as T;
}

export async function getRun(
  baseUrl: string,
  runId: string,
  token: string,
): Promise<{ run: RunView }> {
  return apiFetch<{ run: RunView }>(baseUrl, `runs/${encodeURIComponent(runId)}`, token, {
    method: 'GET',
  });
}

export async function getTranscriptSince(
  baseUrl: string,
  runId: string,
  after: number,
  limit: number,
  token: string,
): Promise<TranscriptFeed> {
  return apiFetch<TranscriptFeed>(baseUrl, `runs/${encodeURIComponent(runId)}/transcript`, token, {
    method: 'GET',
    query: { after: String(after), limit: String(limit) },
  });
}

export async function stopRun(baseUrl: string, runId: string, token: string): Promise<void> {
  await apiFetch<unknown>(baseUrl, `runs/${encodeURIComponent(runId)}/stop`, token, {
    method: 'POST',
    body: {},
  });
}

export async function getCase(
  baseUrl: string,
  caseId: string,
  token: string,
): Promise<{ case: CaseView }> {
  return apiFetch<{ case: CaseView }>(baseUrl, `cases/${encodeURIComponent(caseId)}`, token, {
    method: 'GET',
  });
}

export async function estimateRun(
  baseUrl: string,
  caseId: string,
  body: Record<string, unknown>,
  token: string,
): Promise<{ estimate: CostEstimate }> {
  return apiFetch<{ estimate: CostEstimate }>(
    baseUrl,
    `cases/${encodeURIComponent(caseId)}/runs/estimate`,
    token,
    { method: 'POST', body },
  );
}

export async function createRun(
  baseUrl: string,
  caseId: string,
  body: Record<string, unknown>,
  token: string,
): Promise<{ run: RunView }> {
  return apiFetch<{ run: RunView }>(baseUrl, `cases/${encodeURIComponent(caseId)}/runs`, token, {
    method: 'POST',
    body,
  });
}

/** The engine settings a launch reads, from GET /settings. */
export async function getEngineSettings(
  baseUrl: string,
  token: string,
): Promise<{ default_provider: string; default_model: string; litellm_base_url: string }> {
  const view = await apiFetch<{
    config: { default_provider: string; default_model: string; litellm_base_url: string };
  }>(baseUrl, 'settings', token, { method: 'GET' });
  return view.config;
}

/** Launch for the confirmed destination; the server refuses (428) if settings changed since. */
export async function launchRun(
  baseUrl: string,
  runId: string,
  token: string,
  capUsd: number | undefined,
  expected: { provider: string; model: string; baseUrl: string },
): Promise<{ run: RunView }> {
  return apiFetch<{ run: RunView }>(baseUrl, `runs/${encodeURIComponent(runId)}/launch`, token, {
    method: 'POST',
    body: {
      confirm_cost: true,
      cost_cap_usd: capUsd,
      expected_provider: expected.provider,
      expected_model: expected.model,
      expected_base_url: expected.baseUrl,
    },
  });
}

export async function listProcedures(
  baseUrl: string,
  token: string,
): Promise<{ procedures: ProcedureEntry[] }> {
  return apiFetch<{ procedures: ProcedureEntry[] }>(baseUrl, 'procedures', token, {
    method: 'GET',
  });
}

/** Parse `host:port` (IPv6 as `[::1]:port`); refuse a malformed or non-loopback address. */
export function resolveApiBaseUrl(address: string): string {
  const url = URL.canParse(`http://${address}`) ? new URL(`http://${address}`) : undefined;
  // URL drops the scheme's default port, so an explicit `:80` reads back as ''.
  const port = Number(url?.port || 80);
  const wellFormed =
    url !== undefined &&
    `${url.hostname}:${port}` === address.toLowerCase() &&
    url.username === '' &&
    url.password === '' &&
    url.pathname === '/' &&
    Number.isInteger(port) &&
    port > 0;
  if (!url || !wellFormed) throw new Error(`Invalid API address: ${address}`);
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  if (!isLoopbackHost(host)) {
    throw new Error(
      'The room command only connects to a loopback address. Use --api with 127.0.0.1, localhost, or [::1].',
    );
  }
  return apiBaseUrl(url.hostname, String(port));
}
