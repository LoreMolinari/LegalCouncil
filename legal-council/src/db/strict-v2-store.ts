import type Database from 'better-sqlite3';
import type { CostEvent, TranscriptEntry } from '../types/engine.js';
import type { LoadedRun, RunStore } from '../types/run-store.js';
import type { StrictV2ReplayContract } from '../types/strict-v2-replay-contract.js';
import { strictV2Decode } from '../types/strict-v2-canonical.js';
import type { StrictWorkerIdentity, StrictWorkerWrites } from '../types/strict-worker-contract.js';
import type {
  StrictV2Compatibility,
  StrictV2UncertainCost,
  StrictV2Snapshot,
} from '../types/strict-v2-history.js';
import { adaptVerifiedStrictV2History } from './strict-v2-adapter-validated.js';
import { adaptVerifiedStrictV2GenerationHistory } from './strict-v2-adapter-generations.js';
import { adaptExperimentalPersistedGenerationPricing } from './strict-v2-experimental-pricing-adapter.js';
import { collectStrictV2RawHistory } from './strict-v2-history.js';
import { STRICT_V2_VERSION16_EXPECTATIONS } from './strict-v2-attempt-migration.js';
import { assertStrictV2VersionedSchema } from './strict-v2-versioned-schema.js';
import {
  checkStrictV2GenerationPolicy,
  checkStrictV2WorkerPricingPolicy,
} from './strict-v2-generation-policy.js';
import type { AdapterOpts } from './strict-v2-worker-context.js';
import { createStrictV2StoreWrites, bindStrictV2Store } from './strict-v2-store-writes.js';
import {
  checkStrictV2DispatchEvidence,
  verifyStrictV2InFlight,
} from './strict-v2-store-inflight.js';

type DiagnosticValidator = (
  history: ReturnType<typeof adaptVerifiedStrictV2History>,
  compatibility: StrictV2Compatibility,
) => { ok: boolean; spendUsd?: number };

function unsupported(): never {
  throw new Error('Strict v2 store mutation is not implemented');
}

function identifier(value: string): void {
  if (typeof value !== 'string' || !value || value.length > 512)
    throw new Error('Invalid strict v2 identifier');
}

function inRead<T>(db: Database.Database, read: () => T): T {
  if (db.inTransaction) throw new Error('Strict v2 store read cannot nest');
  return db.transaction(read).deferred();
}

function checkStrictV2StoreSchema(db: Database.Database): void {
  try {
    assertStrictV2VersionedSchema(db, STRICT_V2_VERSION16_EXPECTATIONS);
  } catch {
    throw new Error('Strict v2 schema unavailable or invalid');
  }
}

function absentHistory(raw: ReturnType<typeof collectStrictV2RawHistory>): boolean {
  if (raw.roots.length) return false;
  if (
    raw.runs.length ||
    raw.checkpoints.length ||
    raw.attempts.length ||
    raw.journal.length ||
    raw.operations.length ||
    raw.calls.length ||
    raw.decisions.length ||
    raw.costs.length ||
    raw.transcripts.length ||
    raw.outcomes.length
  )
    throw new Error('Incomplete strict v2 history');
  return true;
}

function historyHasCapRefusal(history: ReturnType<typeof adaptVerifiedStrictV2History>): boolean {
  return history.journal.some((entry) => {
    const decoded = strictV2Decode(entry) as { event: { type: string } };
    return decoded.event.type === 'cap_refusal';
  });
}

function loadVerifiedRun(
  history: ReturnType<typeof adaptVerifiedStrictV2History>,
  capRefused: boolean,
): { loaded: LoadedRun; transcripts: TranscriptEntry[]; costs: StrictV2UncertainCost[] } {
  const snapshot = strictV2Decode(history.snapshot) as StrictV2Snapshot;
  const children = history.children.map((child) => strictV2Decode(child.checkpoint));
  const loaded: LoadedRun = {
    snapshot: snapshot.run,
    children: children as LoadedRun['children'],
    recordedSpendUsd: history.root.spendUsd,
    capRefused,
  };
  return { loaded, transcripts: history.transcripts, costs: history.costs };
}

function read(
  db: Database.Database,
  rootId: string,
  binding: StrictV2Compatibility,
  validate: DiagnosticValidator,
  replay?: StrictV2ReplayContract,
): { loaded: LoadedRun; transcripts: TranscriptEntry[]; costs: StrictV2UncertainCost[] } | null {
  identifier(rootId);
  checkStrictV2StoreSchema(db);
  const raw = collectStrictV2RawHistory(db, rootId);
  if (absentHistory(raw)) return null;
  checkStoreJournal(raw);
  checkStrictV2DispatchEvidence(raw);
  let history: ReturnType<typeof adaptVerifiedStrictV2History>;
  let result: { ok: boolean; spendUsd?: number };
  let capRefused: boolean;
  if (replay?.generationPricing || raw.attempts.length > 1) {
    if (!replay?.generationPricing && !replay?.generations)
      throw new Error('Unsupported strict v2 generation history');
    const priced = replay.generationPricing
      ? adaptExperimentalPersistedGenerationPricing(db, rootId, binding, replay.generationPricing)
      : undefined;
    const verified =
      priced ?? adaptVerifiedStrictV2GenerationHistory(db, rootId, binding, replay.generations!);
    history = verified.history;
    capRefused = verified.state.capRefused;
    if (priced && replay.generationPricing)
      checkStrictV2WorkerPricingPolicy(replay.generationPricing, history, binding, 'active', {
        records: priced.records,
        markers: priced.markers,
      });
    else checkStrictV2GenerationPolicy(replay.validateGenerations, history, binding, 'active');
    const attempt = verified.state.attempts.at(-1);
    result = {
      ok:
        verified.state.status === 'running' &&
        attempt?.state === 'active' &&
        verified.state.calls.every((call) => call.state === 'committed'),
      spendUsd: history.root.spendUsd,
    };
  } else {
    history = adaptVerifiedStrictV2History(db, rootId);
    result = validate(structuredClone(history), structuredClone(binding));
    if (result?.ok !== true) throw new Error('Invalid or unsupported strict v2 history');
    capRefused = historyHasCapRefusal(history);
  }
  if (
    result?.ok !== true ||
    !Number.isFinite(result.spendUsd) ||
    result.spendUsd !== history.root.spendUsd ||
    history.root.id !== rootId
  )
    throw new Error('Invalid or unsupported strict v2 history');
  return loadVerifiedRun(history, capRefused);
}

function checkStoreJournal(raw: ReturnType<typeof collectStrictV2RawHistory>): void {
  if (
    raw.roots.length !== 1 ||
    raw.roots[0].root_revision !== raw.journal.length ||
    raw.journal.some((entry, index) => entry.root_revision !== index + 1)
  )
    throw new Error('Invalid strict v2 journal revision');
}

function childRoot(db: Database.Database, childId: string): string {
  identifier(childId);
  checkStrictV2StoreSchema(db);
  const row = db
    .prepare('SELECT root_id FROM main.strict_v2_checkpoints WHERE child_id = ?')
    .get(childId) as { root_id: string } | undefined;
  if (!row) throw new Error('Strict v2 child not found');
  return row.root_id;
}

/**
 * Diagnostic reader for the supported v2 history subset. It is not admission authority.
 * Mutations fail closed. Multi-generation reads additionally require a trusted, synchronous
 * generation-aware policy; production launch stays disabled.
 */
export function createStrictV2Store(
  db: Database.Database,
  compatibility: StrictV2Compatibility,
  validate: DiagnosticValidator,
  replay?: StrictV2ReplayContract,
): RunStore {
  const binding = { ...compatibility };
  return {
    createSnapshot: unsupported,
    openTurn: unsupported,
    dispatchActor: unsupported,
    actorSucceeded: unsupported,
    actorFailed: unsupported,
    checkpointTurn: unsupported,
    finishChild: unsupported,
    load: (rootId) => inRead(db, () => read(db, rootId, binding, validate, replay)?.loaded ?? null),
    readTranscript: (childId) =>
      inRead(db, () => {
        const history = read(db, childRoot(db, childId), binding, validate, replay);
        if (!history) throw new Error('Incomplete strict v2 history');
        return history.transcripts.filter((entry) => entry.run_id === childId);
      }),
    readCostEvents: (childId) =>
      inRead(db, () => {
        const history = read(db, childRoot(db, childId), binding, validate, replay);
        if (!history) throw new Error('Incomplete strict v2 history');
        return history.costs
          .filter((cost) => cost.runId === childId)
          .map((cost): CostEvent => ({
            timestamp: cost.timestamp,
            provider: cost.provider,
            model: cost.model,
            cost_usd: cost.costUsd,
            input_tokens: cost.inputTokens,
            output_tokens: cost.outputTokens,
            total_tokens:
              cost.inputTokens === undefined || cost.outputTokens === undefined
                ? undefined
                : cost.inputTokens + cost.outputTokens,
          }));
      }),
  };
}

/** Experimental verified live reads only; writes and production admission remain disabled. */
export function createStrictV2WorkerReadStore(
  db: Database.Database,
  compatibility: StrictV2Compatibility,
  replay: StrictV2ReplayContract,
): RunStore {
  return createStrictV2Store(db, compatibility, replay.validate, replay);
}

/** Experimental worker adapter; no launch, resume, or root settlement authority. */
export function createStrictV2WorkerStore(
  opts: AdapterOpts,
  compatibility: StrictV2Compatibility,
  identity: StrictWorkerIdentity,
  replay: StrictV2ReplayContract,
): { store: RunStore; writes: StrictWorkerWrites } {
  const options = { ...opts };
  const binding = { ...compatibility };
  const owner = Object.freeze({ ...identity });
  const reader = createStrictV2WorkerReadStore(options.db, binding, replay);
  const validate = (rootId: string) => {
    if (!options.db.inTransaction)
      throw new Error('Strict v2 write validation requires a transaction');
    if (!read(options.db, rootId, binding, replay.validate, replay))
      throw new Error('Strict v2 history missing');
  };
  const verifyInFlight = (rootId: string, callId: string) =>
    verifyStrictV2InFlight(options.db, rootId, binding, callId, replay);
  const writes = createStrictV2StoreWrites(options, verifyInFlight, owner, validate, () =>
    checkStrictV2StoreSchema(options.db),
  );
  return { store: bindStrictV2Store(reader, writes, owner), writes };
}
