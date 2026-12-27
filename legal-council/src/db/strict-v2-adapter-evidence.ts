import type { ChildCheckpoint } from '../types/run-store.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import { validStrictV2DispatchBound } from '../types/strict-v2-dispatch.js';
import {
  decodeRowBlob as blob,
  insist,
  strictObject as object,
  strictSame as same,
} from './strict-v2-adapter-decode.js';
import {
  checkExperimentalDecisions,
  checkExperimentalEnvelopeIdentity,
  checkExperimentalRoot,
  checkExperimentalSemanticTransition,
} from './strict-v2-adapter-generation-decisions.js';
import { checkStrictV2SpawnEvidence } from './strict-v2-adapter-spawn-evidence.js';
import type { collectStrictV2RawHistory } from './strict-v2-history.js';
import { encodeStrictV2OutcomeParts } from './strict-v2-outcome-projection.js';

type RawHistory = ReturnType<typeof collectStrictV2RawHistory>;
type Row = Record<string, unknown>;
function checkRoot(raw: RawHistory, rootId: string): Row {
  insist(raw.roots.length === 1 && raw.attempts.length === 1 && raw.decisions.length === 0);
  const root = raw.roots[0];
  const attempt = raw.attempts[0];
  insist(
    root.root_id === rootId &&
      root.protocol_version === 2 &&
      root.engine_revision === 'strict-worker-v1' &&
      root.launch_origin === 'strict_initial_launch' &&
      root.active_generation === 1 &&
      attempt.root_id === rootId &&
      attempt.generation === 1 &&
      typeof attempt.handshake_nonce_id === 'string' &&
      attempt.handshake_nonce_id.length > 0,
  );
  const snapshot = object(blob(root, 'snapshot'));
  insist(snapshot.engineRevision === root.engine_revision);
  return attempt;
}
function checkEnvelope(row: Row, attempt: Row, experimental = false): Row {
  const envelope = object(blob(row, 'arguments'));
  if (experimental) checkExperimentalEnvelopeIdentity(row, envelope, attempt);
  insist(
    same(Object.keys(envelope).sort(), [
      'arguments',
      'child',
      'generation',
      'handshakeNonceId',
      'kind',
      'operationId',
      'processIdentity',
      'rootId',
      'workerPid',
    ]) &&
      row.protocol_version === 2 &&
      envelope.rootId === row.root_id &&
      envelope.generation === row.generation &&
      envelope.operationId === row.operation_id &&
      envelope.kind === row.operation_type &&
      (experimental ||
        (envelope.workerPid === attempt.worker_pid &&
          envelope.processIdentity === attempt.process_identity)) &&
      envelope.handshakeNonceId === attempt.handshake_nonce_id &&
      row.root_id === attempt.root_id &&
      row.generation === attempt.generation,
  );
  checkEnvelopeChild(row, envelope, experimental);
  return envelope;
}
function checkEnvelopeChild(row: Row, envelope: Row, experimental: boolean): void {
  const child = envelope.child === null ? null : object(envelope.child);
  const childKinds = [
    'open',
    'call_dispatch',
    'call_success',
    'call_failure',
    'cap_refusal',
    'checkpoint',
    'finish',
  ];
  insist(
    childKinds.includes(String(row.operation_type)) === (child !== null) &&
      (childKinds.includes(String(row.operation_type)) ||
        [
          'launch',
          'drain',
          'error',
          ...(experimental
            ? ['resume', 'resume_admitted', 'resume_bound', 'resume_abandoned']
            : []),
        ].includes(String(row.operation_type))),
  );
  if (child) {
    const cp = object(child.checkpoint);
    insist(
      same(Object.keys(child).sort(), ['checkpoint', 'expectedRevision', 'id']) &&
        child.id === row.child_id &&
        child.expectedRevision === row.pre_child_revision &&
        row.post_child_revision === Number(row.pre_child_revision) + 1 &&
        cp.childId === child.id &&
        cp.revision === row.post_child_revision &&
        strictV2Encode(cp).sha256 === row.checkpoint_sha256,
    );
  } else {
    insist(
      row.child_id === null &&
        row.pre_child_revision === null &&
        row.post_child_revision === null &&
        row.checkpoint_sha256 === null,
    );
  }
}
function checkExperimentalJournal(
  raw: RawHistory,
  attempts: Map<number, Row>,
  rootId: string,
): void {
  const accepted = checkExperimentalDecisions(raw, rootId);
  const resumed = new Set<number>();
  const operationIds = new Set<unknown>();
  insist(raw.journal.length > 0 && raw.operations.length === raw.journal.length);
  for (const [index, row] of raw.journal.entries()) {
    const attempt = attempts.get(Number(row.generation));
    insist(
      attempt &&
        row.root_id === rootId &&
        row.root_revision === index + 1 &&
        typeof row.operation_id === 'string' &&
        row.operation_id.length > 0 &&
        !operationIds.has(row.operation_id),
    );
    operationIds.add(row.operation_id);
    insist(
      (index === 0 && row.operation_type === 'launch' && row.generation === 1) ||
        (index > 0 && row.operation_type !== 'launch'),
    );
    const envelope = checkEnvelope(row, attempt, true);
    checkOrphanedDrain(row, envelope, attempt, rootId);
    if (row.operation_type === 'resume' || row.operation_type === 'resume_admitted') {
      const decision = accepted.get(Number(row.generation));
      insist(
        decision &&
          !resumed.has(Number(row.generation)) &&
          row.created_at === decision.decidedAt &&
          same(envelope.arguments, {
            requestId: decision.approval.requestId,
            previewToken: decision.approval.previewToken,
            approvedCapUsd: decision.approval.approvedCapUsd,
          }),
      );
      resumed.add(Number(row.generation));
    } else if (row.operation_type === 'resume_bound' || row.operation_type === 'resume_abandoned') {
      checkExperimentalSemanticTransition(row, envelope, attempt);
    } else {
      checkArguments(row, envelope, raw.roots[0]);
    }
    checkOperation(raw, row);
    checkCall(row, envelope, raw.calls);
  }
  insist(
    accepted.size === attempts.size - 1 &&
      resumed.size === accepted.size &&
      raw.calls.every((call) => raw.journal.some((row) => row.operation_id === call.operation_id)),
  );
}

function checkOrphanedDrain(row: Row, envelope: Row, attempt: Row, rootId: string): void {
  if (row.operation_type !== 'drain' || object(envelope.arguments).state !== 'orphaned') return;
  insist(
    attempt.state === 'orphaned' &&
      typeof attempt.ended_at === 'string' &&
      attempt.ended_at.length > 0 &&
      row.created_at === attempt.ended_at &&
      row.operation_id ===
        `recovery-v2:${
          strictV2Encode([rootId, row.generation, Number(row.root_revision) - 1, 'drain']).sha256
        }`,
  );
}

function checkOperation(raw: RawHistory, row: Row): void {
  const operations = raw.operations.filter((op) => op.operation_id === row.operation_id);
  insist(operations.length === 1);
  const op = operations[0];
  insist(
    op.root_id === row.root_id &&
      op.generation === row.generation &&
      op.kind === row.operation_type &&
      op.arguments_sha256 === row.arguments_sha256 &&
      Buffer.isBuffer(op.arguments_bytes) &&
      Buffer.isBuffer(row.arguments_bytes) &&
      op.arguments_bytes.equals(row.arguments_bytes) &&
      blob(op, 'result') === null,
  );
}

function checkArguments(row: Row, envelope: Row, snapshot: Row): void {
  const args = object(envelope.arguments);
  const kind = row.operation_type;
  if (kind === 'launch') {
    insist(same(args, { snapshotSha256: snapshot.snapshot_sha256 }));
  } else if (kind === 'drain') {
    insist(
      same(Object.keys(args), ['state']) && (args.state === 'drained' || args.state === 'orphaned'),
    );
  } else if (kind === 'error' || kind === 'checkpoint') {
    insist(same(args, {}));
  } else if (kind === 'open') {
    const checkpoint = object(object(envelope.child).checkpoint);
    const turn = object(object(checkpoint.openTurn).turn);
    insist(same(args, { turnAct: turn.act }));
  } else if (kind === 'finish') {
    const checkpoint = object(object(envelope.child).checkpoint);
    const terminal = object(checkpoint.terminal);
    insist(
      same(args, { status: terminal.status }) &&
        ['completed', 'stopped', 'stopped_at_cap'].includes(String(terminal.status)),
    );
  } else if (kind === 'cap_refusal') {
    insist(same(Object.keys(args).sort(), ['actorIndex', 'bound']));
  }
}

function checkCall(row: Row, envelope: Row, calls: Row[]): void {
  const isCall = ['call_dispatch', 'call_success', 'call_failure'].includes(
    String(row.operation_type),
  );
  const matches = calls.filter((call) => call.operation_id === row.operation_id);
  insist(matches.length === (isCall ? 1 : 0));
  if (!isCall) return;
  const call = matches[0];
  const args = object(envelope.arguments);
  const receipt = blob(call, 'receipt');
  insist(
    same(args, {
      callId: call.call_id,
      phase: call.phase,
      childId: call.child_id,
      turnOrdinal: call.turn_ordinal,
      actorIndex: call.actor_index,
      receipt,
    }) &&
      row.operation_type === `call_${call.phase}` &&
      call.root_id === row.root_id &&
      call.generation === row.generation &&
      call.child_id === row.child_id,
  );
}

function checkDispatchEvidence(raw: RawHistory): void {
  const dispatches = new Map<unknown, Row>();
  const fields = ['root_id', 'generation', 'child_id', 'turn_ordinal', 'actor_index'] as const;
  for (const call of raw.calls) {
    if (call.phase !== 'dispatch') continue;
    insist(!dispatches.has(call.call_id), 'Invalid strict v2 dispatch identity');
    const receipt = object(blob(call, 'receipt'));
    insist(
      same(receipt, {}) ||
        (Object.keys(receipt).length === 1 && validStrictV2DispatchBound(receipt.bound)),
      'Invalid strict v2 dispatch receipt',
    );
    dispatches.set(call.call_id, call);
  }
  for (const call of raw.calls) {
    if (call.phase === 'dispatch') continue;
    const dispatch = dispatches.get(call.call_id);
    insist(
      dispatch && fields.every((field) => call[field] === dispatch[field]),
      'Invalid strict v2 dispatch identity',
    );
  }
}

function checkJournal(raw: RawHistory, attempt: Row): void {
  insist(raw.journal.length > 0 && raw.operations.length === raw.journal.length);
  for (const row of raw.journal) {
    const envelope = checkEnvelope(row, attempt);
    checkArguments(row, envelope, raw.roots[0]);
    const operations = raw.operations.filter((op) => op.operation_id === row.operation_id);
    insist(operations.length === 1);
    const op = operations[0];
    insist(
      op.root_id === row.root_id &&
        op.generation === row.generation &&
        op.kind === row.operation_type &&
        op.arguments_sha256 === row.arguments_sha256 &&
        Buffer.isBuffer(op.arguments_bytes) &&
        Buffer.isBuffer(row.arguments_bytes) &&
        op.arguments_bytes.equals(row.arguments_bytes) &&
        blob(op, 'result') === null,
    );
    checkCall(row, envelope, raw.calls);
  }
  insist(
    raw.calls.every((call) => raw.journal.some((row) => row.operation_id === call.operation_id)),
  );
}

function checkOutcomes(raw: RawHistory): void {
  const finished = raw.journal.filter((row) => row.operation_type === 'finish');
  insist(raw.outcomes.length === finished.length);
  for (const event of finished) {
    const envelope = object(blob(event, 'arguments'));
    const checkpoint = object(object(envelope.child).checkpoint);
    const sentenza = object(object(checkpoint.terminal).sentenza);
    const outcomes = raw.outcomes.filter((outcome) => outcome.id === event.child_id);
    insist(outcomes.length === 1);
    const outcome = outcomes[0];
    const spend = raw.costs
      .filter((cost) => cost.run_id === event.child_id)
      .reduce((sum, cost) => sum + Number(cost.cost_usd), 0);
    insist(
      outcome.run_id === event.root_id &&
        sentenza.run_id === event.child_id &&
        sentenza.labelled_simulata === true &&
        outcome.procedure_id === sentenza.procedure_id &&
        outcome.fatti === sentenza.fatti &&
        outcome.diritto === sentenza.diritto &&
        outcome.motivazione === sentenza.motivazione &&
        outcome.dispositivo === sentenza.dispositivo &&
        outcome.normalized_outcome === sentenza.normalized_outcome &&
        outcome.penal_outcome_json ===
          encodeStrictV2OutcomeParts(
            sentenza as Parameters<typeof encodeStrictV2OutcomeParts>[0],
          ) &&
        Number.isFinite(spend) &&
        outcome.total_spend_usd === spend &&
        typeof outcome.generated_at === 'string' &&
        outcome.generated_at.length > 0,
    );
  }
}

function checkCheckpoints(raw: RawHistory): void {
  for (const row of raw.checkpoints) {
    const cp = blob(row, 'checkpoint') as ChildCheckpoint;
    insist(cp && cp.childId === row.child_id && cp.revision === row.child_revision);
    const changes = raw.journal.filter((event) => event.child_id === row.child_id);
    if (changes.length) {
      const last = changes[changes.length - 1];
      insist(
        last.post_child_revision === row.child_revision &&
          last.checkpoint_sha256 === row.checkpoint_sha256,
      );
    } else insist(row.child_revision === 1);
  }
}

export function checkStrictV2PersistedEvidence(raw: RawHistory, rootId: string): void {
  const attempt = checkRoot(raw, rootId);
  checkStrictV2SpawnEvidence(raw, rootId);
  checkDispatchEvidence(raw);
  checkJournal(raw, attempt);
  checkCheckpoints(raw);
  insist(
    raw.costs.every((cost) =>
      cost.input_tokens === null || cost.output_tokens === null
        ? cost.total_tokens === null
        : cost.total_tokens === Number(cost.input_tokens) + Number(cost.output_tokens),
    ),
  );
  insist(
    raw.transcripts.every(
      (entry) =>
        entry.created_at === entry.timestamp &&
        (entry.is_ai_generated === 0 || entry.is_ai_generated === 1),
    ),
  );
  checkOutcomes(raw);
}

export function checkExperimentalStrictV2GenerationEvidence(raw: RawHistory, rootId: string): void {
  const attempts = checkExperimentalRoot(raw, rootId);
  checkStrictV2SpawnEvidence(raw, rootId);
  checkDispatchEvidence(raw);
  checkExperimentalJournal(raw, attempts, rootId);
  checkCheckpoints(raw);
  insist(
    raw.costs.every((cost) =>
      cost.input_tokens === null || cost.output_tokens === null
        ? cost.total_tokens === null
        : cost.total_tokens === Number(cost.input_tokens) + Number(cost.output_tokens),
    ) &&
      raw.transcripts.every(
        (entry) =>
          entry.created_at === entry.timestamp &&
          (entry.is_ai_generated === 0 || entry.is_ai_generated === 1),
      ),
  );
  checkOutcomes(raw);
}
