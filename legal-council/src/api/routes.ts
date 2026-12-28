/**
 * Versioned routes for the local API (/api/v1). Handlers only translate HTTP into service calls
 * and back. ROUTE_DEFINITIONS is data: importing this module installs nothing, and
 * createRouteTable() builds an independent, matchable table from any definition list.
 */

import { SCHEMA_VERSION } from '../db/migrations.js';
import { VERSION } from '../version.js';
import { ServiceError } from '../services/errors.js';
import * as workspace from '../services/workspace.js';
import * as settings from '../services/settings.js';
import { isKnownProvider, removeProviderKey, storeProviderKey } from '../services/credentials.js';
import {
  HttpError,
  booleanField,
  headerValue,
  requiredStringField,
  stringField,
  compilePath,
} from './http.js';
import {
  route,
  type Handler,
  type RouteContext,
  type RouteDefinition,
} from './route-definitions.js';
import { healthProof, HEALTH_CHALLENGE_PATTERN, normalizeSocketAddress } from './auth.js';
import * as runReads from '../services/run-reads.js';
import { RUN_ROUTES } from './run-routes.js';

export type { RouteContext, RouteDefinition } from './route-definitions.js';

const API_VERSION = 'v1';
/** Default limit for a JSON body: settings, cases, runs and every other small request. */
export const MAX_JSON_BODY_BYTES = 1024 * 1024;
/**
 * JSON routes that carry a document: the base64 upload (a 50 MB file is about 67 MB of base64)
 * and the dossier edit (a local draft holds the text of every uploaded document).
 */
export const MAX_LARGE_JSON_BODY_BYTES = 70 * 1024 * 1024;
/** Largest document accepted by the raw upload route. */
export const MAX_RAW_BODY_BYTES = 50 * 1024 * 1024;

interface Route {
  method: RouteDefinition['method'];
  pattern: RegExp;
  path: string;
  names: string[];
  auth: boolean;
  raw: boolean;
  /** Largest JSON body the route reads. */
  maxBodyBytes: number;
  handler: Handler;
}

export type RouteTable = readonly Route[];

interface MatchResult {
  matched?: { route: Route; params: Record<string, string> };
  /** True when only the method differs: the path exists under another method. */
  methodMismatch: boolean;
}

/**
 * Health, plus a proof that this server holds the token when the client sends a challenge. The
 * address and port come from the accepting socket, never the Host header, which a relay controls.
 */
function healthReply(ctx: RouteContext): { status: number; body: unknown } {
  const body: Record<string, unknown> = {
    status: 'ok',
    api_version: API_VERSION,
    schema_version: SCHEMA_VERSION,
    version: VERSION,
  };
  const challenge = ctx.query.get('challenge');
  if (challenge !== null) {
    if (!HEALTH_CHALLENGE_PATTERN.test(challenge)) {
      throw new HttpError(400, 'validation_failed', 'challenge must be 32 to 128 hex characters');
    }
    const address = normalizeSocketAddress(ctx.req.socket.localAddress ?? '');
    const port = ctx.req.socket.localPort ?? 0;
    body.address = address;
    body.port = port;
    body.proof = healthProof(ctx.token, challenge, address, port);
  }
  return { status: 200, body };
}

export const ROUTE_DEFINITIONS: readonly RouteDefinition[] = [
  // ─── Health and settings ─────────────────────────────────────────────────────
  route('GET', '/health', healthReply, { auth: false }),
  route('GET', '/settings', (ctx) => ({ status: 200, body: settings.settingsView(ctx.db) })),
  route('PUT', '/settings', async (ctx) => {
    const body = await ctx.readBody();
    // Validate every value before writing any, so a rejected request changes nothing.
    const checked: Array<[string, string]> = [];
    for (const [key, value] of Object.entries(body)) {
      if (typeof value !== 'string' && typeof value !== 'number') {
        throw new HttpError(400, 'validation_failed', `${key} must be a string or number`);
      }
      checked.push([key, settings.validateConfigValue(key, String(value))]);
    }
    const updated = settings.setConfigValues(ctx.db, checked);
    return { status: 200, body: { ...settings.settingsView(ctx.db), updated } };
  }),

  // Provider keys are write-only: they go to the OS keychain and are never returned.
  route('PUT', '/providers/:provider/key', async (ctx) => {
    if (!isKnownProvider(ctx.params.provider)) {
      throw new HttpError(404, 'not_found', `Unknown provider: ${ctx.params.provider}`);
    }
    const body = await ctx.readBody();
    const key = stringField(body, 'key');
    await storeProviderKey(
      ctx.db,
      ctx.params.provider,
      key,
      stringField(body, 'label', { optional: true }),
    );
    return { status: 200, body: settings.settingsView(ctx.db) };
  }),
  route('DELETE', '/providers/:provider/key', async (ctx) => {
    if (!isKnownProvider(ctx.params.provider)) {
      throw new HttpError(404, 'not_found', `Unknown provider: ${ctx.params.provider}`);
    }
    await removeProviderKey(ctx.db, ctx.params.provider);
    return { status: 200, body: settings.settingsView(ctx.db) };
  }),
  route('GET', '/procedures', () => ({
    status: 200,
    body: { procedures: runReads.listProcedures() },
  })),

  // ─── Cases ───────────────────────────────────────────────────────────────────
  route('GET', '/cases', (ctx) => ({
    status: 200,
    body: { cases: workspace.listCaseRecords(ctx.db) },
  })),
  route('POST', '/cases', async (ctx) => {
    const body = await ctx.readBody();
    const case_ = workspace.createCaseRecord(ctx.db, {
      id: stringField(body, 'id', { optional: true }),
      name: stringField(body, 'name', { optional: true }) ?? null,
      procedure_type: requiredStringField(body, 'procedure_type'),
      role: requiredStringField(body, 'role'),
      proceeding_start_date: requiredStringField(body, 'proceeding_start_date'),
    });
    return { status: 201, body: { case: case_ } };
  }),
  route('GET', '/cases/:caseId', (ctx) => ({
    status: 200,
    body: { case: workspace.getCaseOrThrow(ctx.db, ctx.params.caseId) },
  })),
  route('PATCH', '/cases/:caseId', async (ctx) => {
    const body = await ctx.readBody();
    const name = body.name === null ? null : stringField(body, 'name', { optional: true });
    return {
      status: 200,
      body: { case: workspace.updateCaseRecord(ctx.db, ctx.params.caseId, { name }) },
    };
  }),
  route('DELETE', '/cases/:caseId', async (ctx) => {
    await workspace.deleteCaseRecord(ctx.db, ctx.params.caseId, ctx.registry, ctx.log);
    return { status: 204, body: null };
  }),

  // ─── Documents ───────────────────────────────────────────────────────────────
  route('GET', '/cases/:caseId/documents', (ctx) => ({
    status: 200,
    body: { documents: workspace.listDocumentViews(ctx.db, ctx.params.caseId) },
  })),

  /**
   * Raw upload: the document bytes are the body (application/octet-stream). Metadata is in headers:
   * X-Document-Filename (percent-encoded), X-Document-Side, X-Document-Classification. One copy of the
   * file is held in memory, against about four for the JSON route.
   */
  route(
    'POST',
    '/cases/:caseId/documents/raw',
    async (ctx) => {
      const data = await ctx.readRaw();
      const document = await workspace.uploadDocumentWithText(ctx.db, ctx.params.caseId, {
        filename: headerValue(ctx.req, 'x-document-filename', 'X-Document-Filename', true),
        side: headerValue(ctx.req, 'x-document-side', 'X-Document-Side'),
        classification: headerValue(
          ctx.req,
          'x-document-classification',
          'X-Document-Classification',
        ),
        data,
      });
      return { status: 201, body: { document } };
    },
    { raw: true },
  ),
  route(
    'POST',
    '/cases/:caseId/documents',
    async (ctx) => {
      const body = await ctx.readBody();
      const contentBase64 = requiredStringField(body, 'content_base64');
      const data = Buffer.from(contentBase64, 'base64');
      if (data.length === 0)
        throw new HttpError(400, 'validation_failed', 'content_base64 must contain the file bytes');
      const document = await workspace.uploadDocumentWithText(ctx.db, ctx.params.caseId, {
        filename: requiredStringField(body, 'filename'),
        side: requiredStringField(body, 'side'),
        classification: requiredStringField(body, 'classification'),
        data,
      });
      return { status: 201, body: { document } };
    },
    { maxBodyBytes: MAX_LARGE_JSON_BODY_BYTES },
  ),
  route('PATCH', '/cases/:caseId/documents/:documentId', async (ctx) => {
    const body = await ctx.readBody();
    const document = workspace.updateDocumentRecord(
      ctx.db,
      ctx.params.caseId,
      ctx.params.documentId,
      {
        side: stringField(body, 'side', { optional: true }),
        classification: stringField(body, 'classification', { optional: true }),
      },
    );
    return { status: 200, body: { document } };
  }),
  route('DELETE', '/cases/:caseId/documents/:documentId', async (ctx) => {
    await workspace.deleteDocumentRecord(ctx.db, ctx.params.caseId, ctx.params.documentId);
    return { status: 204, body: null };
  }),

  // ─── Dossier ─────────────────────────────────────────────────────────────────
  route('GET', '/cases/:caseId/dossier', (ctx) => ({
    status: 200,
    body: { dossier: workspace.getDossierView(ctx.db, ctx.params.caseId) },
  })),
  route(
    'PUT',
    '/cases/:caseId/dossier',
    async (ctx) => {
      const body = await ctx.readBody();
      const dossier = workspace.editDossier(ctx.db, ctx.params.caseId, {
        facts: stringField(body, 'facts', { optional: true }),
        issues: stringField(body, 'issues', { optional: true }),
        timeline: stringField(body, 'timeline', { optional: true }),
      });
      return { status: 200, body: { dossier } };
    },
    { maxBodyBytes: MAX_LARGE_JSON_BODY_BYTES },
  ),
  route('POST', '/cases/:caseId/dossier/draft', async (ctx) => {
    const body = await ctx.readBody();
    const mode = stringField(body, 'mode', { optional: true }) ?? 'local';
    if (mode === 'local') {
      return {
        status: 200,
        body: { dossier: await workspace.draftDossierLocally(ctx.db, ctx.params.caseId) },
      };
    }
    if (mode === 'ai') {
      const confirmed = booleanField(body, 'provider_disclosure_confirmed') === true;
      const expectedProvider = stringField(body, 'expected_provider', { optional: true });
      const expectedBaseUrl = stringField(body, 'expected_base_url', { optional: true });
      // A missing model is not a malformed request: the 428 names the model to confirm.
      const expectedModel = stringField(body, 'expected_model', { optional: true });
      if ((expectedProvider === undefined) !== (expectedBaseUrl === undefined)) {
        throw new HttpError(
          400,
          'validation_failed',
          'expected_provider and expected_base_url must be provided together',
        );
      }
      return {
        status: 200,
        body: {
          dossier: await workspace.draftDossierWithAi(ctx.db, ctx.params.caseId, {
            providerDisclosureConfirmed: confirmed,
            expectedProvider,
            expectedBaseUrl,
            expectedModel,
          }),
        },
      };
    }
    throw new HttpError(400, 'validation_failed', 'mode must be "local" or "ai"');
  }),
  route('POST', '/cases/:caseId/dossier/finalize', (ctx) => ({
    status: 200,
    body: { dossier: workspace.finalizeCaseDossier(ctx.db, ctx.params.caseId) },
  })),
  route('POST', '/cases/:caseId/dossier/reopen', (ctx) => ({
    status: 200,
    body: { dossier: workspace.reopenCaseDossier(ctx.db, ctx.params.caseId) },
  })),

  // ─── Insights ────────────────────────────────────────────────────────────────
  route('GET', '/cases/:caseId/insights', (ctx) => {
    const insights = workspace.getInsightView(ctx.db, ctx.params.caseId);
    // Unparseable stored insights are read as absent.
    if (!insights)
      throw new ServiceError(
        'not_found',
        `No insights generated for case ${ctx.params.caseId} yet`,
      );
    return { status: 200, body: { insights } };
  }),
  route('POST', '/cases/:caseId/insights', (ctx) => ({
    status: 200,
    body: { insights: workspace.generateInsights(ctx.db, ctx.params.caseId) },
  })),
  ...RUN_ROUTES,
];

/** Compiles definitions into a route table. Each call returns a fresh, independent table. */
export function createRouteTable(
  definitions: readonly RouteDefinition[] = ROUTE_DEFINITIONS,
): RouteTable {
  return definitions.map((definition) => {
    const { pattern, names } = compilePath(`/api/${API_VERSION}${definition.path}`);
    return {
      method: definition.method,
      pattern,
      path: `/api/${API_VERSION}${definition.path}`,
      names,
      auth: definition.auth ?? true,
      raw: definition.raw ?? false,
      maxBodyBytes: definition.maxBodyBytes ?? MAX_JSON_BODY_BYTES,
      handler: definition.handler,
    };
  });
}

/** Find a route for a method and path. */
export function matchRoute(table: RouteTable, method: string, pathname: string): MatchResult {
  let methodMismatch = false;
  for (const candidate of table) {
    const match = candidate.pattern.exec(pathname);
    if (!match) continue;
    if (candidate.method !== method) {
      methodMismatch = true;
      continue;
    }
    const params: Record<string, string> = {};
    candidate.names.forEach((name, index) => {
      try {
        params[name] = decodeURIComponent(match[index + 1]);
      } catch {
        throw new HttpError(
          400,
          'validation_failed',
          `Path parameter ${name} is not valid percent-encoding`,
        );
      }
    });
    return { matched: { route: candidate, params }, methodMismatch: false };
  }
  return { methodMismatch };
}

export function allowedMethodsFor(table: RouteTable, pathname: string): string[] {
  return table
    .filter((candidate) => candidate.pattern.test(pathname))
    .map((candidate) => candidate.method);
}
