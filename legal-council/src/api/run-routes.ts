/**
 * Simulation run routes: create, estimate, list, read, launch, stop, results, transcript, export.
 * Handlers translate HTTP into run-service calls; the registry says which runs this process runs.
 */

import type { ExportFormat } from '../types/domain.js';
import { estimatePendingRun, estimateRun, createRunRecord } from '../services/run-estimate.js';
import {
  assertLaunchDestination,
  requestStop,
  startLaunch,
  type LaunchDestination,
} from '../services/run-launch.js';
import * as runReads from '../services/run-reads.js';
import * as runExport from '../services/run-export.js';
import type { Axes, RunSetup } from '../services/run-setup.js';
import { DEFAULT_RUN_COUNT } from '../run-defaults.js';
import { ServiceError } from '../services/errors.js';
import { HttpError, booleanField, numberField, objectField, requiredStringField } from './http.js';
import type { SimulationProfile } from '../types/engine.js';
import { route, type RouteContext, type RouteDefinition } from './route-definitions.js';

/** The run as the API reports it (throws not_found for an unknown run). */
const viewOf = (ctx: RouteContext, runId: string) =>
  runReads.getRunView(ctx.db, runId, ctx.registry);

function setupFromBody(body: Record<string, unknown>): RunSetup {
  const profile = objectField(body, 'profile') as Partial<SimulationProfile> | undefined;
  const axes = body.axes;
  if (axes !== undefined && !Array.isArray(axes))
    throw new HttpError(400, 'validation_failed', 'axes must be an array');
  return {
    procedureId: requiredStringField(body, 'procedure_id'),
    nRuns: numberField(body, 'n_runs') ?? DEFAULT_RUN_COUNT,
    profile,
    axes: axes as Axes | undefined,
    capUsd: numberField(body, 'cost_cap_usd'),
  };
}

/** A transcript offset or cursor: a non-negative integer SQLite can bind. */
function transcriptPosition(raw: string, name: string): number {
  const value = Number(raw);
  if (raw.trim() === '' || !Number.isSafeInteger(value) || value < 0)
    throw new HttpError(400, 'validation_failed', `${name} must be a non-negative integer`);
  return value;
}

/** The page size: absent means 200; anything but a decimal integer from 1 to 1000 is refused. */
function transcriptLimit(raw: string | null): number {
  if (raw === null) return 200;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < 1 || value > 1000)
    throw new HttpError(400, 'validation_failed', 'limit must be an integer from 1 to 1000');
  return value;
}

function expectedDestination(body: Record<string, unknown>): LaunchDestination {
  if (
    body.expected_provider === undefined &&
    body.expected_model === undefined &&
    body.expected_base_url === undefined
  ) {
    throw new ServiceError(
      'consent_required',
      'Confirm the launch destination with expected_provider, expected_model and expected_base_url.',
    );
  }
  return {
    provider: requiredStringField(body, 'expected_provider'),
    model: requiredStringField(body, 'expected_model'),
    baseUrl: requiredStringField(body, 'expected_base_url'),
  };
}

/** The run routes, in the order the table matches them. */
export const RUN_ROUTES: readonly RouteDefinition[] = [
  route('GET', '/cases/:caseId/runs', (ctx) => ({
    status: 200,
    body: { runs: runReads.listCaseRuns(ctx.db, ctx.params.caseId, ctx.registry) },
  })),
  route('POST', '/cases/:caseId/runs/estimate', async (ctx) => {
    const body = await ctx.readBody();
    const setup = setupFromBody(body);
    return {
      status: 200,
      body: { estimate: estimateRun(ctx.db, ctx.params.caseId, setup) },
    };
  }),
  route('POST', '/cases/:caseId/runs', async (ctx) => {
    const body = await ctx.readBody();
    const run = createRunRecord(ctx.db, ctx.params.caseId, setupFromBody(body));
    return { status: 201, body: { run: viewOf(ctx, run.id) } };
  }),
  route('GET', '/runs/compare', (ctx) => {
    const left = ctx.query.get('left');
    const right = ctx.query.get('right');
    if (!left || !right)
      throw new HttpError(400, 'validation_failed', 'left and right query parameters are required');
    return { status: 200, body: runReads.compareRuns(ctx.db, left, right, ctx.registry) };
  }),
  route('GET', '/runs/:runId', (ctx) => ({
    status: 200,
    body: { run: viewOf(ctx, ctx.params.runId) },
  })),
  route('GET', '/runs/:runId/estimate', (ctx) => ({
    status: 200,
    body: { estimate: estimatePendingRun(ctx.db, ctx.params.runId) },
  })),
  route('POST', '/runs/:runId/launch', async (ctx) => {
    const body = await ctx.readBody();
    if (booleanField(body, 'confirm_cost') !== true) {
      throw new ServiceError(
        'consent_required',
        'Set confirm_cost to true to launch. The run spends provider credit up to its cost cap.',
      );
    }
    const expected = expectedDestination(body);
    const options = { capUsd: numberField(body, 'cost_cap_usd'), registry: ctx.registry };
    assertLaunchDestination(ctx.db, expected);
    const handle = await startLaunch(ctx.db, ctx.params.runId, options, ctx.log);
    // The run keeps going after the response; the service persists its outcome.
    handle.done.catch((err: unknown) =>
      ctx.log(
        `Run outcome could not be saved: ${err instanceof Error ? err.message : 'unknown error'}`,
      ),
    );
    return { status: 202, body: { run: viewOf(ctx, handle.runId) } };
  }),
  route('POST', '/runs/:runId/stop', (ctx) => {
    viewOf(ctx, ctx.params.runId);
    requestStop(ctx.registry, ctx.params.runId);
    return { status: 202, body: { run_id: ctx.params.runId, stop_requested: true } };
  }),
  route('GET', '/runs/:runId/results', (ctx) => ({
    status: 200,
    body: { results: runReads.getRunResults(ctx.db, ctx.params.runId, ctx.registry) },
  })),
  route('GET', '/runs/:runId/transcript', (ctx) => {
    const limit = transcriptLimit(ctx.query.get('limit'));
    // Cursor mode for live polling: entries written after `after`, in write order.
    const afterParam = ctx.query.get('after');
    if (afterParam !== null) {
      const after = transcriptPosition(afterParam, 'after');
      viewOf(ctx, ctx.params.runId);
      const page = runReads.listRunTranscriptSince(ctx.db, ctx.params.runId, after, limit);
      return {
        status: 200,
        body: { ...page, total: runReads.countRunTranscript(ctx.db, ctx.params.runId), limit },
      };
    }
    const offset = transcriptPosition(ctx.query.get('offset') ?? '0', 'offset');
    viewOf(ctx, ctx.params.runId);
    return {
      status: 200,
      body: {
        entries: runReads.listRunTranscript(ctx.db, ctx.params.runId, limit, offset),
        total: runReads.countRunTranscript(ctx.db, ctx.params.runId),
        limit,
        offset,
      },
    };
  }),
  route('GET', '/runs/:runId/export', async (ctx) => {
    viewOf(ctx, ctx.params.runId);
    const format = (ctx.query.get('format') ?? 'json') as ExportFormat;
    const language = ctx.query.get('language') ?? 'it';
    let reportLanguage: runExport.ReportLanguage = 'it';
    if (format === 'pdf') {
      if (!runExport.isReportLanguage(language)) {
        throw new HttpError(400, 'validation_failed', 'language must be it or en');
      }
      reportLanguage = language;
    }
    const exported = await runExport.exportRun(
      ctx.db,
      ctx.params.runId,
      format,
      ctx.registry,
      reportLanguage,
    );
    const safeId = ctx.params.runId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'run';
    const filename = `run-${safeId}.${exported.format}`;
    if (exported.format === 'pdf') {
      return { status: 200, binary: exported.content, contentType: exported.contentType, filename };
    }
    return { status: 200, text: exported.content, contentType: exported.contentType, filename };
  }),
];
