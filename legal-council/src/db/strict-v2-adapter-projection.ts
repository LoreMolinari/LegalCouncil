import type {
  StrictV2Call,
  StrictV2History,
  StrictV2JournalEntry,
} from '../types/strict-v2-history.js';
import type { TranscriptEntry } from '../types/engine.js';
import { decodeBlob, ERR_INCOMPLETE, insist } from './strict-v2-adapter-decode.js';
import type {
  RawCheckpointRow,
  RawAttemptRow,
  RawCallRow,
  RawCostRow,
  RawTranscriptRow,
  RawRootRow,
} from './strict-v2-adapter-rows.js';

// ── Children / Checkpoints ──────────────────────────────────────────────────

export function buildChildren(
  raw: RawCheckpointRow[],
  journalJson: { json: string }[],
): StrictV2History['children'] {
  // Check if each child has a 'finish' event
  const finishedChildren = new Set<string>();
  for (const j of journalJson) {
    const entry = JSON.parse(j.json) as StrictV2JournalEntry;
    if (entry.event.type === 'finish' && 'childId' in entry.event) {
      finishedChildren.add(entry.event.childId);
    }
  }

  return raw.map((cp) => {
    const decoded = decodeBlob(cp.checkpoint_bytes, cp.checkpoint_sha256);
    return {
      childId: cp.child_id,
      parentId: cp.root_id,
      terminal: finishedChildren.has(cp.child_id),
      checkpoint: { json: JSON.stringify(decoded) as never, sha256: cp.checkpoint_sha256 },
    };
  });
}

// ── Attempts ────────────────────────────────────────────────────────────────

export function buildAttempts(
  raw: RawAttemptRow[],
  allowUnbound = false,
): StrictV2History['attempts'] {
  return raw.map((a) => {
    insist(a.state !== 'draining', `${ERR_INCOMPLETE}: draining attempt unsupported`);
    insist(
      ['active', 'drained', 'orphaned', ...(allowUnbound ? ['unbound', 'abandoned'] : [])].includes(
        a.state,
      ) &&
        (a.state === 'unbound' || a.state === 'abandoned'
          ? a.worker_pid === null && a.process_identity === null
          : Number.isSafeInteger(a.worker_pid) &&
            Number(a.worker_pid) > 0 &&
            typeof a.process_identity === 'string' &&
            a.process_identity.length > 0),
      `${ERR_INCOMPLETE}: unknown attempt state`,
    );
    return {
      rootId: a.root_id,
      generation: a.generation,
      ownerPid: a.worker_pid,
      processIdentity: a.process_identity,
      state: a.state as 'active' | 'drained' | 'orphaned' | 'unbound' | 'abandoned',
    };
  });
}

// ── Calls ───────────────────────────────────────────────────────────────────

export function buildCalls(rawCalls: RawCallRow[], allowUncertain = false): StrictV2Call[] {
  // Deduplicate by call_id; prefer success over dispatch. Failures are unsupported.
  const byCall = new Map<string, RawCallRow>();
  for (const c of rawCalls) {
    // Validate every phase, not just the final phase selected for the DTO.
    insist(
      allowUncertain || c.phase !== 'failure',
      `${ERR_INCOMPLETE}: failure receipt is uncertain`,
    );
    insist(
      c.phase === 'dispatch' || c.phase === 'success' || c.phase === 'failure',
      `${ERR_INCOMPLETE}: unknown call phase`,
    );
    decodeBlob(c.receipt_bytes, c.receipt_sha256);
    const existing = byCall.get(c.call_id);
    if (!existing || phaseRank(c.phase) > phaseRank(existing.phase)) {
      byCall.set(c.call_id, c);
    }
  }

  const result: StrictV2Call[] = [];
  for (const c of [...byCall.values()]) {
    result.push({
      rootId: c.root_id,
      generation: c.generation,
      childId: c.child_id,
      turnOrdinal: c.turn_ordinal,
      actorIndex: c.actor_index,
      callId: c.call_id,
      state:
        c.phase === 'success' ? 'committed' : c.phase === 'failure' ? 'uncertain' : 'dispatched',
    });
  }
  return result;
}

function phaseRank(p: string): number {
  switch (p) {
    case 'dispatch':
      return 0;
    case 'success':
    case 'failure':
      return 2;
    default:
      return -1;
  }
}

// ── Costs ───────────────────────────────────────────────────────────────────

export function buildCosts(raw: RawCostRow[], allowPartial = false): StrictV2History['costs'] {
  return raw.map((c) => {
    insist(
      allowPartial || (c.input_tokens !== null && c.output_tokens !== null),
      `${ERR_INCOMPLETE}: missing token usage`,
    );
    return {
      id: c.id,
      runId: c.run_id,
      timestamp: c.timestamp,
      provider: c.provider,
      model: c.model,
      ...(c.input_tokens === null ? {} : { inputTokens: c.input_tokens }),
      ...(c.output_tokens === null ? {} : { outputTokens: c.output_tokens }),
      costUsd: c.cost_usd,
    };
  });
}

// ── Transcripts ─────────────────────────────────────────────────────────────

export function buildTranscripts(raw: RawTranscriptRow[]): TranscriptEntry[] {
  return raw.map((t) => ({
    id: t.id,
    run_id: t.run_id,
    sequence_number: t.sequence_number ?? 0,
    actor: t.actor,
    act_type: t.act_type as TranscriptEntry['act_type'],
    content: t.content,
    is_ai_generated: Boolean(t.is_ai_generated),
    phase_id: t.phase_id ?? '',
    turn_act: t.turn_act ?? '',
    timestamp: t.timestamp ?? '',
  }));
}

// ── Root metadata ───────────────────────────────────────────────────────────

export function buildRoot(
  rawRoots: RawRootRow[],
  costs: StrictV2History['costs'],
  runStatus: string,
): StrictV2History['root'] {
  const raw = rawRoots[0];
  insist(raw !== undefined, `${ERR_INCOMPLETE}: no root`);
  const spend = costs.reduce((s, c) => s + c.costUsd, 0);
  insist(runStatus === 'errored' || runStatus === 'running', `${ERR_INCOMPLETE}: root status`);
  const status = runStatus;
  return {
    id: raw.root_id,
    status,
    revision: raw.root_revision,
    capUsd: raw.full_cap,
    spendUsd: spend,
  };
}
