import { strictV2Decode, strictV2Encode } from '../types/strict-v2-canonical.js';
import type {
  StrictV2Bytes,
  StrictV2Cost,
  StrictV2Event,
  StrictV2JournalEntry,
  StrictV2UncertainCost,
} from '../types/strict-v2-history.js';
import type { TranscriptEntry } from '../types/engine.js';
import type { ActorResult } from '../types/run-store.js';
import { readStrictV2CallIdentity } from './strict-v2-call-identity.js';
import { strictV2OperationMatchesJournal } from './strict-v2-receipt-identity.js';
import { validStrictV2DispatchBound } from '../types/strict-v2-dispatch.js';
import { decodeBlob, ERR_INCOMPLETE, insist } from './strict-v2-adapter-decode.js';
import type { RawJournalRow, RawCallRow, RawOpRow } from './strict-v2-adapter-rows.js';
import {
  abandonedEventFromRaw,
  admittedEventFromRaw,
  boundEventFromRaw,
  type ExperimentalSemanticEvent,
} from './strict-v2-adapter-semantic-events.js';

const NULL_SHA256 = '0000000000000000000000000000000000000000000000000000000000000000';

export function buildJournal(
  rawJournals: RawJournalRow[],
  rawCalls: RawCallRow[],
): { entries: StrictV2JournalEntry[]; bytes: StrictV2Bytes[] } {
  return buildJournalEntries(rawJournals, rawCalls, false) as {
    entries: StrictV2JournalEntry[];
    bytes: StrictV2Bytes[];
  };
}

type ExperimentalResume = {
  type: 'resume';
  requestId: string;
  previewToken: string;
  approvedCapUsd: number;
  ownerPid: number;
  processIdentity: string;
};

type ExperimentalEntry = Omit<StrictV2JournalEntry, 'event'> & {
  event: StrictV2Event | ExperimentalResume | ExperimentalSemanticEvent;
};

/** Maps an explicitly persisted resume envelope, never an inferred decision or attempt. */
export function buildExperimentalGenerationJournal(
  rawJournals: RawJournalRow[],
  rawCalls: RawCallRow[],
): { entries: ExperimentalEntry[]; bytes: StrictV2Bytes[] } {
  return buildJournalEntries(rawJournals, rawCalls, true);
}

function buildJournalEntries(
  rawJournals: RawJournalRow[],
  rawCalls: RawCallRow[],
  experimental: boolean,
): { entries: ExperimentalEntry[]; bytes: StrictV2Bytes[] } {
  insist(rawJournals.length > 0, `${ERR_INCOMPLETE}: empty journal`);

  // Build lookup for call identities.
  const callOpMap = new Map<string, RawCallRow>();
  for (const c of rawCalls) {
    callOpMap.set(c.operation_id, c);
  }

  const entries: ExperimentalEntry[] = [];
  const bytesList: StrictV2Bytes[] = [];
  let prevSha: string | null = NULL_SHA256;

  for (const row of rawJournals) {
    // 1. Decode arguments_bytes → event
    const decodedArgs = decodeBlob(row.arguments_bytes, row.arguments_sha256);
    const event =
      experimental && row.operation_type === 'resume'
        ? resumeEventFromRaw(decodedArgs)
        : experimental && row.operation_type === 'resume_admitted'
          ? admittedEventFromRaw(decodedArgs)
          : experimental && row.operation_type === 'resume_bound'
            ? boundEventFromRaw(decodedArgs)
            : experimental && row.operation_type === 'resume_abandoned'
              ? abandonedEventFromRaw(decodedArgs)
              : eventFromRaw(decodedArgs, row, callOpMap);
    insist(event, `${ERR_INCOMPLETE}: unrecognised event type`);

    // 2. Build the journal entry
    const entry: ExperimentalEntry = {
      version: 2,
      rootId: row.root_id,
      revision: row.root_revision,
      generation: experimental ? requireGeneration(row.generation) : (row.generation ?? 1),
      operationId: row.operation_id,
      previousSha256: prevSha === NULL_SHA256 ? null : prevSha,
      event,
    };

    // 3. Encode for the chain and for the replay validator
    const entryBytes = strictV2Encode(entry);
    bytesList.push(entryBytes);

    prevSha = entryBytes.sha256;
    entries.push(entry);
  }

  return { entries, bytes: bytesList };
}

function requireGeneration(generation: number | null): number {
  insist(Number.isSafeInteger(generation) && Number(generation) > 0, ERR_INCOMPLETE);
  return generation as number;
}

function resumeEventFromRaw(decoded: unknown): ExperimentalResume {
  insist(decoded && typeof decoded === 'object' && !Array.isArray(decoded), ERR_INCOMPLETE);
  const envelope = decoded as Record<string, unknown>;
  const args = envelope.arguments;
  insist(args && typeof args === 'object' && !Array.isArray(args), ERR_INCOMPLETE);
  const approval = args as Record<string, unknown>;
  insist(
    strictV2Encode(Object.keys(approval).sort()).json ===
      strictV2Encode(['approvedCapUsd', 'previewToken', 'requestId']).json &&
      typeof approval.requestId === 'string' &&
      approval.requestId.length > 0 &&
      typeof approval.previewToken === 'string' &&
      approval.previewToken.length > 0 &&
      typeof approval.approvedCapUsd === 'number' &&
      Number.isFinite(approval.approvedCapUsd) &&
      approval.approvedCapUsd >= 0 &&
      Number.isSafeInteger(envelope.workerPid) &&
      Number(envelope.workerPid) > 0 &&
      typeof envelope.processIdentity === 'string' &&
      envelope.processIdentity.length > 0,
    ERR_INCOMPLETE,
  );
  return {
    type: 'resume',
    requestId: approval.requestId,
    previewToken: approval.previewToken,
    approvedCapUsd: approval.approvedCapUsd,
    ownerPid: envelope.workerPid as number,
    processIdentity: envelope.processIdentity,
  };
}

// ── Event transformation ────────────────────────────────────────────────────

/**
 * Convert a decoded arguments blob into a StrictV2Event union.
 *
 * The raw worker store encodes events with its own field names (e.g.
 * `worker_pid`, `child_id`). The replay validator expects canonical union
 * names (`ownerPid`, `childId`, `callId`). This maps between schemas.
 */
function eventFromRaw(
  decoded: unknown,
  row: RawJournalRow,
  callOpMap: Map<string, RawCallRow>,
): StrictV2Event | null {
  if (!decoded || typeof decoded !== 'object') return null;
  const envelope = decoded as Record<string, unknown>;
  const d =
    envelope.arguments && typeof envelope.arguments === 'object'
      ? (envelope.arguments as Record<string, unknown>)
      : envelope;

  // The journal kind identifies worker envelopes; older diagnostic fixtures use type.
  const typeField = d.type as string | undefined;
  const opType = row.operation_type ?? '';
  const eventType = typeField ?? opType;

  switch (eventType) {
    case 'launch': {
      return {
        type: 'launch',
        snapshotSha256: (d.snapshot_sha256 as string) ?? (d.snapshotSha256 as string) ?? '',
        ...readWorkerIdentity(envelope, d),
      };
    }

    case 'drain': {
      return {
        type: 'drain',
        ...readWorkerIdentity(envelope, d),
        state: (d.state as 'drained' | 'orphaned' | undefined) ?? 'drained',
      };
    }

    case 'error': {
      return { type: 'error' };
    }

    default:
      return childEventFromRaw(eventType, d, row, callOpMap);
  }
}

function dispatchEventFromRaw(
  d: Record<string, unknown>,
  row: RawJournalRow,
  callOpMap: Map<string, RawCallRow>,
): StrictV2Event {
  const receipt = d.receipt;
  let bound;
  if (receipt !== undefined) {
    insist(receipt && typeof receipt === 'object' && !Array.isArray(receipt), ERR_INCOMPLETE);
    const fields = Object.keys(receipt);
    if (fields.length) {
      bound = (receipt as Record<string, unknown>).bound;
      insist(fields.length === 1 && validStrictV2DispatchBound(bound), ERR_INCOMPLETE);
    }
  }
  return {
    type: 'dispatch',
    childId: (d.child_id as string) ?? (d.childId as string) ?? row.child_id ?? '',
    preRevision: Number(d.pre_child_revision ?? d.preRevision ?? row.pre_child_revision ?? 0),
    ...readStrictV2CallIdentity(d, callOpMap.get(row.operation_id), 'dispatch'),
    ...(bound ? { bound } : {}),
    checkpointSha256: getCheckpointSha(row),
  };
}

function capRefusalFromRaw(d: Record<string, unknown>, row: RawJournalRow): StrictV2Event {
  insist(validStrictV2DispatchBound(d.bound), ERR_INCOMPLETE);
  return {
    type: 'cap_refusal',
    childId: row.child_id ?? '',
    preRevision: Number(row.pre_child_revision),
    actorIndex: Number(d.actorIndex),
    bound: d.bound,
    checkpointSha256: getCheckpointSha(row),
  };
}

function childEventFromRaw(
  eventType: string,
  d: Record<string, unknown>,
  row: RawJournalRow,
  callOpMap: Map<string, RawCallRow>,
): StrictV2Event | null {
  switch (eventType) {
    case 'open': {
      return {
        type: 'open',
        childId: (d.child_id as string) ?? (d.childId as string) ?? row.child_id ?? '',
        preRevision: Number(d.pre_child_revision ?? d.preRevision ?? row.pre_child_revision ?? 0),
        checkpointSha256: getCheckpointSha(row),
      };
    }

    case 'dispatch':
    case 'call_dispatch':
      return dispatchEventFromRaw(d, row, callOpMap);

    case 'cap_refusal':
      return capRefusalFromRaw(d, row);

    case 'success':
    case 'call_success':
      return successEventFromRaw(d, row, callOpMap);

    case 'call_failure':
      return failureEventFromRaw(d, row, callOpMap);

    case 'checkpoint':
    case 'retire': {
      return {
        type: 'retire',
        childId: (d.child_id as string) ?? (d.childId as string) ?? row.child_id ?? '',
        preRevision: Number(d.pre_child_revision ?? d.preRevision ?? row.pre_child_revision ?? 0),
        checkpointSha256: getCheckpointSha(row),
      };
    }

    case 'finish': {
      return {
        type: 'finish',
        childId: (d.child_id as string) ?? (d.childId as string) ?? row.child_id ?? '',
        preRevision: Number(d.pre_child_revision ?? d.preRevision ?? row.pre_child_revision ?? 0),
        status: (d.status as 'completed' | 'stopped' | 'stopped_at_cap' | undefined) ?? 'stopped',
        checkpointSha256: getCheckpointSha(row),
      };
    }

    default:
      return null;
  }
}

function failureEventFromRaw(
  d: Record<string, unknown>,
  row: RawJournalRow,
  callOpMap: Map<string, RawCallRow>,
): StrictV2Event {
  const receipt = d.receipt as Record<string, unknown>;
  insist(
    receipt &&
      typeof receipt === 'object' &&
      !Array.isArray(receipt) &&
      strictV2Encode(Object.keys(receipt).sort()).json === strictV2Encode(['cost', 'error']).json &&
      typeof receipt.error === 'string',
    ERR_INCOMPLETE,
  );
  return {
    type: 'failure',
    childId: (d.childId as string) ?? row.child_id ?? '',
    preRevision: Number(row.pre_child_revision ?? 0),
    ...readStrictV2CallIdentity(d, callOpMap.get(row.operation_id), 'failure'),
    error: receipt.error,
    cost: receipt.cost as StrictV2UncertainCost | null,
    checkpointSha256: getCheckpointSha(row),
  };
}

function successEventFromRaw(
  d: Record<string, unknown>,
  row: RawJournalRow,
  callOpMap: Map<string, RawCallRow>,
): StrictV2Event {
  const receipt =
    d.receipt && typeof d.receipt === 'object' ? (d.receipt as Record<string, unknown>) : d;
  const result = receipt.result as ActorResult | null;
  const cost = receipt.cost as StrictV2Cost | null;
  const transcript = receipt.transcript as TranscriptEntry | null;
  if (receipt !== d) insist(receipt.complete === true, `${ERR_INCOMPLETE}: incomplete cost`);
  insist(result, `${ERR_INCOMPLETE}: success missing result`);
  insist(cost, `${ERR_INCOMPLETE}: success missing cost`);
  return {
    type: 'success',
    childId: (d.child_id as string) ?? (d.childId as string) ?? row.child_id ?? '',
    preRevision: Number(d.pre_child_revision ?? d.preRevision ?? row.pre_child_revision ?? 0),
    ...readStrictV2CallIdentity(d, callOpMap.get(row.operation_id), 'success'),
    result,
    cost,
    transcript: transcript ?? null,
    checkpointSha256: getCheckpointSha(row),
  };
}

function readWorkerIdentity(
  envelope: Record<string, unknown>,
  args: Record<string, unknown>,
): { ownerPid: number; processIdentity: string } {
  const nestedPid = args.worker_pid ?? args.owner_pid ?? args.ownerPid ?? args.workerPid;
  const nestedIdentity = args.processIdentity ?? args.process_identity;
  if (envelope !== args) {
    insist(
      nestedPid === undefined || nestedPid === envelope.workerPid,
      `${ERR_INCOMPLETE}: worker PID conflict`,
    );
    insist(
      nestedIdentity === undefined || nestedIdentity === envelope.processIdentity,
      `${ERR_INCOMPLETE}: worker identity conflict`,
    );
  }
  return {
    ownerPid: Number((envelope !== args ? envelope.workerPid : nestedPid) ?? 0),
    processIdentity:
      ((envelope !== args ? envelope.processIdentity : nestedIdentity) as string) ?? '',
  };
}

function getCheckpointSha(row: RawJournalRow): string {
  insist(row.checkpoint_sha256, `${ERR_INCOMPLETE}: missing historical checkpoint hash`);
  return row.checkpoint_sha256;
}

// ── Operation receipts ──────────────────────────────────────────────────────
export function buildReceipts(
  rawOps: RawOpRow[],
  journalBytes: StrictV2Bytes[],
  rawJournals: RawJournalRow[],
): { operationId: string; journalSha256: string }[] {
  const opMap = new Map<string, number>();
  for (let i = 0; i < journalBytes.length; i++) {
    opMap.set((strictV2Decode(journalBytes[i]) as StrictV2JournalEntry).operationId, i);
  }
  const receipts: { operationId: string; journalSha256: string }[] = [];
  for (const op of rawOps) {
    decodeBlob(op.arguments_bytes, op.arguments_sha256);
    decodeBlob(op.result_bytes, op.result_sha256);
    const idx = opMap.get(op.operation_id);
    insist(idx !== undefined, `${ERR_INCOMPLETE}: operation without journal`);
    insist(
      strictV2OperationMatchesJournal(op, rawJournals[idx]),
      `${ERR_INCOMPLETE}: operation/journal conflict`,
    );
    receipts.push({
      operationId: op.operation_id,
      journalSha256: journalBytes[idx].sha256,
    });
  }
  return receipts;
}
