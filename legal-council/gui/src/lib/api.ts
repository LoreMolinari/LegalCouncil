// Typed client for the local Legal Council API (docs/api-v1.md).
// The bearer token is read from the in-memory store only and is never persisted.
import { useStore } from './store';
import { ApiError } from './api-error';
import type {
  CostEstimate,
  CreateCaseInput,
  Case,
  Classification,
  Dossier,
  DossierDraftBody,
  DossierPatch,
  DocumentPatch,
  DocumentView,
  UploadedDocument,
  Health,
  InsightsResponse,
  Procedure,
  RunComparison,
  RunRequestBody,
  RunResults,
  RunView,
  Side,
  SettingsPatch,
  SettingsView,
  TranscriptFeed,
  TranscriptPage,
  TextExportFormat,
  ReportLanguage,
} from './api-types';

export * from './api-types';
export { ApiError } from './api-error';

const DEFAULT_API_BASE_URL = '/api/v1';
export const API_BASE_URL: string = import.meta.env.VITE_LC_API_BASE_URL || DEFAULT_API_BASE_URL;

const DEFAULT_TIMEOUT_MS = 120_000;

// ─── Client ────────────────────────────────────────────────────

interface ApiClientOptions {
  baseUrl?: string;
  /** Returns the bearer token, or null/empty when none is set. */
  getToken?: () => string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

interface SendOptions {
  body?: unknown;
  /** Raw body (a File) sent as application/octet-stream with metadata headers. */
  raw?: { body: Blob; headers: Record<string, string> };
  query?: Record<string, string | number>;
  /** Routes other than GET /health require the bearer token. */
  auth?: boolean;
  accept?: string;
}

function parseErrorEnvelope(
  text: string,
): { code: string; message: string; field: string | null } | null {
  try {
    const parsed = JSON.parse(text) as {
      error?: { code?: unknown; message?: unknown; field?: unknown };
    };
    const error = parsed?.error;
    if (error && typeof error.code === 'string') {
      return {
        code: error.code,
        message: typeof error.message === 'string' ? error.message : error.code,
        field: typeof error.field === 'string' ? error.field : null,
      };
    }
  } catch {
    // Not JSON (for example, an HTML or plain-text proxy error).
  }
  return null;
}

async function toApiError(response: Response): Promise<ApiError> {
  const text = await response.text().catch(() => '');
  const envelope = parseErrorEnvelope(text);
  if (envelope) {
    return new ApiError('http', response.status, envelope.code, envelope.message, envelope.field);
  }
  if (response.status >= 500) {
    return new ApiError(
      'unavailable',
      response.status,
      'unavailable',
      'Local API server is not reachable',
    );
  }
  return new ApiError('http', response.status, 'unknown', `HTTP ${response.status}`);
}

async function readJson<T>(response: Response): Promise<T> {
  if (response.status === 204) return undefined as T;
  try {
    return (await response.json()) as T;
  } catch {
    throw new ApiError(
      'http',
      response.status,
      'invalid_response',
      'Server returned an invalid response',
    );
  }
}

type ApiRequest = (method: Method, path: string, options?: SendOptions) => Promise<Response>;

function readRunPdf(send: ApiRequest, runId: string, language: ReportLanguage): Promise<Blob> {
  return send('GET', `/runs/${encodeURIComponent(runId)}/export`, {
    query: { format: 'pdf', language },
    accept: 'application/pdf',
  }).then((response) => response.blob());
}

function createSender(options: ApiClientOptions): ApiRequest {
  const baseUrl = (options.baseUrl ?? API_BASE_URL).replace(/\/+$/, '');
  const fetchImpl: typeof fetch = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const getToken = options.getToken ?? (() => null);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  async function send(method: Method, path: string, opts: SendOptions = {}): Promise<Response> {
    const headers: Record<string, string> = { Accept: opts.accept ?? 'application/json' };
    if (opts.auth !== false) {
      const token = getToken()?.trim();
      if (!token) throw new ApiError('token_missing', 401, 'unauthorized', 'API token is not set');
      headers.Authorization = `Bearer ${token}`;
    }
    const init: RequestInit = { method, headers };
    if (opts.raw) {
      headers['Content-Type'] = 'application/octet-stream';
      Object.assign(headers, opts.raw.headers);
      init.body = opts.raw.body;
    } else if (method !== 'GET') {
      // Every write, including DELETE, is covered by the JSON content-type gate. Empty body: {}.
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body ?? {});
    }
    const query = opts.query
      ? `?${new URLSearchParams(Object.entries(opts.query).map(([k, v]) => [k, String(v)])).toString()}`
      : '';

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(`${baseUrl}${path}${query}`, {
        ...init,
        signal: controller.signal,
      });
      if (!response.ok) throw await toApiError(response);
      return response;
    } catch (err) {
      if (err instanceof ApiError) throw err;
      // fetch rejects on network failure and on abort (timeout).
      throw new ApiError('unavailable', 0, 'unavailable', 'Local API server is not reachable');
    } finally {
      clearTimeout(timer);
    }
  }

  return send;
}

export function createApiClient(options: ApiClientOptions = {}) {
  const send = createSender(options);
  const json = async <T>(method: Method, path: string, opts?: SendOptions): Promise<T> =>
    readJson<T>(await send(method, path, opts));

  /**
   * One request, one field of its JSON body. The server wraps every payload under a named key
   * (`{ cases: [...] }`, `{ case: {...} }`); this is the one place that unwraps it.
   */
  const unwrap = async <T>(
    key: string,
    method: Method,
    path: string,
    opts?: SendOptions,
  ): Promise<T> => (await json<Record<string, T>>(method, path, opts))[key];

  const ack = async (method: Method, path: string, opts?: SendOptions): Promise<void> => {
    await send(method, path, opts);
  };

  const id = (value: string) => encodeURIComponent(value);

  return {
    // Health and settings
    health: () => json<Health>('GET', '/health', { auth: false }),
    getSettings: () => json<SettingsView>('GET', '/settings'),
    putSettings: (patch: SettingsPatch) => json<SettingsView>('PUT', '/settings', { body: patch }),
    /** Stores a provider key in the server's OS keychain. Write-only: the key is never returned. */
    setProviderKey: (provider: string, key: string) =>
      json<SettingsView>('PUT', `/providers/${id(provider)}/key`, { body: { key } }),
    removeProviderKey: (provider: string) =>
      json<SettingsView>('DELETE', `/providers/${id(provider)}/key`),
    listProcedures: () => unwrap<Procedure[]>('procedures', 'GET', '/procedures'),

    // Cases
    listCases: () => unwrap<Case[]>('cases', 'GET', '/cases'),
    createCase: (input: CreateCaseInput) => unwrap<Case>('case', 'POST', '/cases', { body: input }),
    updateCase: (caseId: string, patch: { name: string | null }) =>
      unwrap<Case>('case', 'PATCH', `/cases/${id(caseId)}`, { body: patch }),
    /** Removes the case with its documents, dossier, insights and runs. 409 while a simulation is running. */
    deleteCase: (caseId: string) => ack('DELETE', `/cases/${id(caseId)}`),
    getCase: (caseId: string) => unwrap<Case>('case', 'GET', `/cases/${id(caseId)}`),

    // Documents
    listDocuments: (caseId: string) =>
      unwrap<DocumentView[]>('documents', 'GET', `/cases/${id(caseId)}/documents`),
    /** Raw upload: the file is the request body. Metadata travels in X-Document-* headers. */
    uploadDocumentRaw: (
      caseId: string,
      file: File,
      meta: { side: Side; classification: Classification },
    ) =>
      unwrap<UploadedDocument>('document', 'POST', `/cases/${id(caseId)}/documents/raw`, {
        raw: {
          body: file,
          headers: {
            'X-Document-Filename': encodeURIComponent(file.name),
            'X-Document-Side': meta.side,
            'X-Document-Classification': meta.classification,
          },
        },
      }),
    deleteDocument: (caseId: string, documentId: string) =>
      ack('DELETE', `/cases/${id(caseId)}/documents/${id(documentId)}`),
    updateDocument: (caseId: string, documentId: string, patch: DocumentPatch) =>
      unwrap<DocumentView>(
        'document',
        'PATCH',
        `/cases/${id(caseId)}/documents/${id(documentId)}`,
        { body: patch },
      ),

    // Dossier
    getDossier: (caseId: string) =>
      unwrap<Dossier>('dossier', 'GET', `/cases/${id(caseId)}/dossier`),
    saveDossier: (caseId: string, patch: DossierPatch) =>
      unwrap<Dossier>('dossier', 'PUT', `/cases/${id(caseId)}/dossier`, { body: patch }),
    draftDossier: (caseId: string, body: DossierDraftBody = { mode: 'local' }) =>
      unwrap<Dossier>('dossier', 'POST', `/cases/${id(caseId)}/dossier/draft`, { body }),
    finalizeDossier: (caseId: string) =>
      unwrap<Dossier>('dossier', 'POST', `/cases/${id(caseId)}/dossier/finalize`, { body: {} }),
    reopenDossier: (caseId: string) =>
      unwrap<Dossier>('dossier', 'POST', `/cases/${id(caseId)}/dossier/reopen`, { body: {} }),

    // Insights. Returns null when no insights have been generated yet (404 not_found).
    getInsights: async (caseId: string): Promise<InsightsResponse | null> => {
      try {
        return await json<InsightsResponse>('GET', `/cases/${id(caseId)}/insights`);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404 && err.code === 'not_found') return null;
        throw err;
      }
    },
    generateInsights: (caseId: string) =>
      json<InsightsResponse>('POST', `/cases/${id(caseId)}/insights`),

    listRuns: (caseId: string) => unwrap<RunView[]>('runs', 'GET', `/cases/${id(caseId)}/runs`),
    estimateRun: (caseId: string, body: RunRequestBody) =>
      unwrap<CostEstimate>('estimate', 'POST', `/cases/${id(caseId)}/runs/estimate`, { body }),
    estimatePendingRun: (runId: string) =>
      unwrap<CostEstimate>('estimate', 'GET', `/runs/${id(runId)}/estimate`),
    createRun: (caseId: string, body: RunRequestBody) =>
      unwrap<RunView>('run', 'POST', `/cases/${id(caseId)}/runs`, { body }),
    getRun: (runId: string) => unwrap<RunView>('run', 'GET', `/runs/${id(runId)}`),
    /**
     * The user must confirm the cost and destination in the UI first. confirm_cost is always sent
     * as true here; the server refuses (428) when the destination is no longer the one in settings.
     */
    launchRun: (runId: string, expected: { provider: string; model: string; baseUrl: string }) =>
      unwrap<RunView>('run', 'POST', `/runs/${id(runId)}/launch`, {
        body: {
          confirm_cost: true,
          expected_provider: expected.provider,
          expected_model: expected.model,
          expected_base_url: expected.baseUrl,
        },
      }),
    stopRun: (runId: string) => ack('POST', `/runs/${id(runId)}/stop`, { body: {} }),
    getResults: (runId: string) =>
      unwrap<RunResults>('results', 'GET', `/runs/${id(runId)}/results`),
    getTranscript: (runId: string, page: { limit?: number; offset?: number } = {}) =>
      json<TranscriptPage>('GET', `/runs/${id(runId)}/transcript`, {
        query: { limit: page.limit ?? 200, offset: page.offset ?? 0 },
      }),
    /** Live polling: entries written after `after` (0 for the start), in write order. */
    getTranscriptSince: (runId: string, after: number, limit = 200) =>
      json<TranscriptFeed>('GET', `/runs/${id(runId)}/transcript`, { query: { after, limit } }),
    /** Returns the export as text. The caller saves it as a file. Nothing is written on the server. */
    exportRun: async (runId: string, format: TextExportFormat) => {
      const response = await send('GET', `/runs/${id(runId)}/export`, {
        query: { format },
        accept: '*/*',
      });
      return {
        text: await response.text(),
        contentType: response.headers.get('content-type') ?? '',
      };
    },
    exportRunPdf: (runId: string, language: ReportLanguage = 'it') =>
      readRunPdf(send, runId, language),
    compareRuns: (left: string, right: string) =>
      json<RunComparison>('GET', '/runs/compare', { query: { left, right } }),
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;

/** Default client for the app. Uses the in-memory token from the store. */
export const api: ApiClient = createApiClient({
  baseUrl: API_BASE_URL,
  getToken: () => useStore.getState().apiToken,
});
