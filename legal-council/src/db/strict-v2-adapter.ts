import type Database from 'better-sqlite3';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import type { StrictV2Bytes, StrictV2History } from '../types/strict-v2-history.js';
import { collectStrictV2RawHistory } from './strict-v2-history.js';
import { buildStrictV2Outcomes, type RawOutcomeRow } from './strict-v2-outcome-projection.js';
import { decodeBlob, ERR_INCOMPLETE, insist } from './strict-v2-adapter-decode.js';
import { buildJournal, buildReceipts } from './strict-v2-adapter-journal.js';
import {
  buildChildren,
  buildAttempts,
  buildCalls,
  buildCosts,
  buildTranscripts,
  buildRoot,
} from './strict-v2-adapter-projection.js';
import type {
  RawRootRow,
  RawJournalRow,
  RawCheckpointRow,
  RawOpRow,
  RawCallRow,
  RawAttemptRow,
  RawCostRow,
  RawTranscriptRow,
} from './strict-v2-adapter-rows.js';

// ── Public adapter ──────────────────────────────────────────────────────────

/**
 * Convert raw BLOB history rows into a typed `StrictV2History` suitable for
 * the replay validator (`validateStrictV2History`).
 *
 * The adapter:
 * 1. Reads raw rows via `collectStrictV2RawHistory`.
 * 2. Decodes the BLOB fields it uses as canonical bytes with SHA-256 verification.
 * 3. Rejects some incomplete records (missing BLOBs, bad checksums, unknown events).
 * 4. Reconstructs `StrictV2JournalEntry[]` with a proper `previousSha256` chain.
 * 5. Maps worker-schema event fields to the canonical replay union.
 * 6. Builds `operationReceipts` referencing journal entry hashes.
 * 7. Transforms child/attempt/call/cost/transcript/outcome rows into canonical shapes.
 *
 * Must not authorize resume: not all persisted evidence is validated.
 *
 * Size ceilings: raw BLOB columns carry full record content. This adapter
 * passes raw sizes through to the validator, which enforces its own semantic
 * limits (e.g. capUsd ≤ 1e9, token counts ≤ 1e9). Oversized BLOBs will be
 * caught by the validator's type checks.
 */
export function adaptStrictV2RawHistory(db: Database.Database, rootId: string): StrictV2History {
  if (typeof rootId !== 'string' || rootId.length === 0 || rootId.length > 512) {
    throw new Error('Invalid strict v2 root');
  }

  // collectStrictV2RawHistory returns typed raw rows for each table.
  const raw = collectStrictV2RawHistory(db, rootId);

  // Status must come from the same snapshot as the remaining evidence.
  const run = raw.runs.find((row) => row.id === rootId);
  insist(run && typeof run.status === 'string', `${ERR_INCOMPLETE}: missing root run`);
  const runStatus = run.status;

  const roots = validateRoots(raw);
  validateRunFamily(raw.runs, raw.checkpoints, rootId);

  return buildHistory({
    roots,
    journals: raw.journal,
    checkpoints: raw.checkpoints,
    operations: raw.operations,
    calls: raw.calls,
    attempts: raw.attempts,
    costs: raw.costs,
    transcripts: raw.transcripts,
    outcomes: raw.outcomes,
    runStatus,
  });
}

function validateRunFamily(
  runs: Record<string, unknown>[],
  checkpoints: RawCheckpointRow[],
  rootId: string,
): void {
  const root = runs.find((row) => row.id === rootId);
  const children = runs.filter((row) => row.id !== rootId);
  const childIds = new Set(children.map((row) => row.id));
  insist(
    root?.parent_run_id === null &&
      children.every((row) => row.parent_run_id === rootId && typeof row.id === 'string') &&
      childIds.size === children.length &&
      checkpoints.length === children.length &&
      checkpoints.every((cp) => cp.root_id === rootId && childIds.has(cp.child_id)) &&
      new Set(checkpoints.map((cp) => cp.child_id)).size === children.length,
    `${ERR_INCOMPLETE}: run family/checkpoint mismatch`,
  );
}

function validateRoots(raw: ReturnType<typeof collectStrictV2RawHistory>): RawRootRow[] {
  insist(raw.roots && raw.roots.length > 0, `${ERR_INCOMPLETE}: no strict_v2_roots`);
  insist(raw.journal && raw.journal.length > 0, `${ERR_INCOMPLETE}: empty strict_v2_journal`);
  return raw.roots;
}

function buildHistory({
  roots,
  journals,
  checkpoints,
  operations,
  calls,
  attempts,
  costs,
  transcripts,
  outcomes,
  runStatus,
}: {
  roots: RawRootRow[];
  journals: RawJournalRow[];
  checkpoints: RawCheckpointRow[];
  operations: RawOpRow[];
  calls: RawCallRow[];
  attempts: RawAttemptRow[];
  costs: RawCostRow[];
  transcripts: RawTranscriptRow[];
  outcomes: RawOutcomeRow[];
  runStatus: string;
}): StrictV2History {
  // Build journal entries with hash chain.
  const { bytes: journalBytes } = buildJournal(journals, calls);

  // Build operation receipts.
  const operationReceipts = buildReceipts(operations, journalBytes, journals);
  insist(
    operationReceipts.length === journalBytes.length,
    `${ERR_INCOMPLETE}: receipt/journal count mismatch`,
  );

  // Build remaining structures.
  const children = buildChildren(checkpoints, journalBytes);
  const attemptsMapped = buildAttempts(attempts);
  const callsMapped = buildCalls(calls);
  const costsMapped = buildCosts(costs);
  const transcriptsMapped = buildTranscripts(transcripts);
  const outcomesMapped = buildStrictV2Outcomes(outcomes);
  const root = buildRoot(roots, costsMapped, runStatus);

  const snapshotCanonical = strictV2Encode(
    decodeBlob(roots[0].snapshot_bytes, roots[0].snapshot_sha256),
  );

  return assembleHistory(
    snapshotCanonical,
    journalBytes,
    operationReceipts,
    root,
    children,
    attemptsMapped,
    callsMapped,
    costsMapped,
    transcriptsMapped,
    outcomesMapped,
  );
}

/** Assemble the final `StrictV2History` object after all building
 * blocks are computed. Kept separate to keep
 * `adaptStrictV2RawHistory` within the 70-line budget. */
function assembleHistory(
  snapshot: StrictV2Bytes,
  journalBytes: StrictV2Bytes[],
  operationReceipts: { operationId: string; journalSha256: string }[],
  root: StrictV2History['root'],
  children: StrictV2History['children'],
  attempts: StrictV2History['attempts'],
  calls: StrictV2History['calls'],
  costs: StrictV2History['costs'],
  transcripts: StrictV2History['transcripts'],
  outcomes: StrictV2History['outcomes'],
): StrictV2History {
  return {
    snapshot,
    journal: journalBytes,
    operationReceipts,
    root,
    children,
    attempts,
    calls,
    costs,
    transcripts,
    outcomes,
  };
}
