import type Database from 'better-sqlite3';
import type { StrictV2GenerationContract } from '../types/strict-v2-replay-contract.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import type {
  StrictV2Compatibility,
  StrictV2History,
  StrictV2ReplayState,
  StrictV2Snapshot,
} from '../types/strict-v2-history.js';
import { decodeBlob, insist, strictSame } from './strict-v2-adapter-decode.js';
import { checkExperimentalStrictV2GenerationEvidence } from './strict-v2-adapter-evidence.js';
import { buildExperimentalGenerationJournal, buildReceipts } from './strict-v2-adapter-journal.js';
import {
  buildAttempts,
  buildCalls,
  buildChildren,
  buildCosts,
  buildRoot,
  buildTranscripts,
} from './strict-v2-adapter-projection.js';
import { buildStrictV2Outcomes } from './strict-v2-outcome-projection.js';
import {
  collectStrictV2RawHistory,
  collectStrictV2RawHistoryWithPricing,
} from './strict-v2-history.js';

type RawHistory = ReturnType<typeof collectStrictV2RawHistory>;

function collectGenerationHistory(db: Database.Database, rootId: string): RawHistory {
  const { history, pricingEvidence } = collectStrictV2RawHistoryWithPricing(db, rootId);
  insist(pricingEvidence.length === 0, 'Unmarked generation pricing evidence');
  return history;
}

function verifyProjection(raw: RawHistory, state: StrictV2ReplayState): void {
  const attempts = [...state.attempts].sort((left, right) => left.generation - right.generation);
  const persistedAttempts = raw.attempts
    .map((attempt) => ({
      rootId: attempt.root_id,
      generation: attempt.generation,
      ownerPid: attempt.worker_pid,
      processIdentity: attempt.process_identity,
      state: attempt.state,
    }))
    .sort((left, right) => Number(left.generation) - Number(right.generation));
  insist(strictSame(attempts, persistedAttempts));
  insist(raw.checkpoints.length === state.children.size);
  for (const row of raw.checkpoints) {
    const child = state.children.get(String(row.child_id));
    insist(
      child &&
        row.root_id === state.snapshot.run.root.id &&
        row.child_revision === child.revision &&
        row.checkpoint_sha256 === strictV2Encode(child).sha256,
    );
  }
  const root = raw.runs.filter((row) => row.id === state.snapshot.run.root.id);
  const childIds = new Set(state.children.keys());
  insist(
    root.length === 1 &&
      root[0].status === state.status &&
      root[0].parent_run_id === null &&
      raw.runs.length === childIds.size + 1 &&
      raw.runs.every(
        (row) =>
          row.id === state.snapshot.run.root.id ||
          (typeof row.id === 'string' &&
            childIds.has(row.id) &&
            row.parent_run_id === state.snapshot.run.root.id),
      ),
  );
}

function buildPersistedHistory(raw: RawHistory, rootId: string): StrictV2History {
  checkExperimentalStrictV2GenerationEvidence(raw, rootId);
  const mapped = buildExperimentalGenerationJournal(raw.journal, raw.calls);
  const root = raw.roots[0];
  const run = raw.runs.find((row) => row.id === rootId);
  insist(run && typeof run.status === 'string');
  const costs = buildCosts(raw.costs, true);
  return {
    snapshot: strictV2Encode(
      decodeBlob(root.snapshot_bytes, root.snapshot_sha256) as StrictV2Snapshot,
    ),
    journal: mapped.bytes,
    operationReceipts: buildReceipts(raw.operations, mapped.bytes, raw.journal),
    root: buildRoot([root], costs, run.status),
    children: buildChildren(raw.checkpoints, mapped.bytes),
    attempts: buildAttempts(raw.attempts, true),
    calls: buildCalls(raw.calls, true),
    costs,
    transcripts: buildTranscripts(raw.transcripts),
    outcomes: buildStrictV2Outcomes(
      raw.outcomes.map((outcome) => ({
        ...outcome,
        run_id: outcome.id,
      })),
    ),
  };
}

export function adaptStrictV2GenerationRawHistory(
  raw: RawHistory,
  rootId: string,
  compatibility: StrictV2Compatibility,
  generation: StrictV2GenerationContract,
): { history: StrictV2History; state: StrictV2ReplayState } {
  const history = buildPersistedHistory(raw, rootId);
  const state = generation.verify(structuredClone(history), structuredClone(compatibility));
  verifyProjection(raw, state);
  return { history, state };
}

/**
 * Read persisted generation evidence and verify its snapshot, transitions and projections.
 * Accepted decision rows are not proof of authenticated approval, owner provenance or
 * atomic admission; the returned history must never authorize execution.
 */
export function adaptVerifiedStrictV2GenerationHistory(
  db: Database.Database,
  rootId: string,
  compatibility: StrictV2Compatibility,
  generation: StrictV2GenerationContract,
): { history: StrictV2History; state: StrictV2ReplayState; admissionAllowed: false } {
  const read = () => {
    const raw = collectGenerationHistory(db, rootId);
    const { history, state } = adaptStrictV2GenerationRawHistory(
      raw,
      rootId,
      compatibility,
      generation,
    );
    return { history, state, admissionAllowed: false as const };
  };
  return db.inTransaction ? read() : db.transaction(read).deferred();
}

/**
 * Reconstruct and replay a persisted experimental generation stream in one read snapshot.
 * This is not the verified adapter, an admission decision, or proof of owner liveness,
 * approval authentication, preview freshness, or atomic budget reservation.
 */
export function replayExperimentalPersistedStrictV2Generations(
  db: Database.Database,
  rootId: string,
  generation: StrictV2GenerationContract,
): { state: StrictV2ReplayState; admissionAllowed: false } {
  const read = () => {
    const raw = collectGenerationHistory(db, rootId);
    const history = buildPersistedHistory(raw, rootId);
    const state = generation.replay(history);
    verifyProjection(raw, state);
    const sorted = (values: unknown[]) => values.map((value) => strictV2Encode(value).json).sort();
    insist(
      strictSame(sorted(history.calls), sorted(state.calls)) &&
        strictSame(sorted(history.costs), sorted(state.costs)) &&
        strictSame(sorted(history.transcripts), sorted(state.transcripts)) &&
        strictSame(sorted(history.outcomes), sorted(state.outcomes)),
    );
    return { state, admissionAllowed: false as const };
  };
  return db.inTransaction ? read() : db.transaction(read).deferred();
}
