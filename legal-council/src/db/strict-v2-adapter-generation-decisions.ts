import {
  decodeRowBlob as blob,
  insist,
  strictObject as object,
  strictSame as same,
} from './strict-v2-adapter-decode.js';
import type { collectStrictV2RawHistory } from './strict-v2-history.js';

type RawHistory = ReturnType<typeof collectStrictV2RawHistory>;
type Row = Record<string, unknown>;

export function checkExperimentalRoot(raw: RawHistory, rootId: string): Map<number, Row> {
  insist(raw.roots.length === 1 && raw.attempts.length > 0);
  const root = raw.roots[0];
  const snapshot = object(blob(root, 'snapshot'));
  const attempts = new Map<number, Row>();
  insist(
    root.root_id === rootId &&
      root.protocol_version === 2 &&
      root.engine_revision === 'strict-worker-v1' &&
      root.launch_origin === 'strict_initial_launch' &&
      snapshot.engineRevision === root.engine_revision,
  );
  for (const attempt of raw.attempts) {
    insist(
      attempt.root_id === rootId &&
        Number.isSafeInteger(attempt.generation) &&
        Number(attempt.generation) > 0 &&
        !attempts.has(Number(attempt.generation)) &&
        typeof attempt.handshake_nonce_id === 'string' &&
        attempt.handshake_nonce_id.length > 0 &&
        ((['unbound', 'abandoned'].includes(String(attempt.state)) &&
          attempt.worker_pid === null &&
          attempt.process_identity === null) ||
          (['active', 'drained', 'orphaned'].includes(String(attempt.state)) &&
            Number.isSafeInteger(attempt.worker_pid) &&
            Number(attempt.worker_pid) > 0 &&
            typeof attempt.process_identity === 'string' &&
            attempt.process_identity.length > 0)) &&
        typeof attempt.started_at === 'string' &&
        attempt.started_at.length > 0 &&
        (['unbound', 'active'].includes(String(attempt.state))
          ? attempt.ended_at === null
          : typeof attempt.ended_at === 'string' && attempt.ended_at.length > 0),
    );
    attempts.set(Number(attempt.generation), attempt);
  }
  insist(
    [...attempts.keys()].every((generation) => generation <= attempts.size) &&
      root.active_generation === attempts.size &&
      root.root_revision === raw.journal.length,
  );
  return attempts;
}

export function checkExperimentalDecisions(
  raw: RawHistory,
  rootId: string,
): Map<number, { approval: Row; decidedAt: string }> {
  const accepted = new Map<number, { approval: Row; decidedAt: string }>();
  const requests = new Set<string>();
  for (const row of raw.decisions) {
    const approval = object(blob(row, 'approval'));
    const receipt = object(blob(row, 'receipt'));
    insist(
      row.root_id === rootId &&
        typeof row.request_id === 'string' &&
        row.request_id.length > 0 &&
        !requests.has(row.request_id) &&
        typeof row.code === 'string' &&
        row.code.length > 0 &&
        typeof row.decided_at === 'string' &&
        row.decided_at.length > 0 &&
        same(Object.keys(approval).sort(), [
          'acknowledgeUncertainCharges',
          'approvedCapUsd',
          'confirmCost',
          'previewToken',
          'requestId',
          'rootId',
          'version',
        ]) &&
        approval.version === 2 &&
        approval.rootId === rootId &&
        approval.requestId === row.request_id &&
        typeof approval.previewToken === 'string' &&
        approval.previewToken.length > 0 &&
        typeof approval.approvedCapUsd === 'number' &&
        Number.isFinite(approval.approvedCapUsd) &&
        approval.approvedCapUsd >= 0 &&
        approval.approvedCapUsd < 1e100 &&
        approval.confirmCost === true &&
        approval.acknowledgeUncertainCharges === true &&
        same(receipt, {
          approval,
          decision: row.decision,
          code: row.code,
          generation: row.generation,
          decidedAt: row.decided_at,
        }),
    );
    requests.add(row.request_id);
    if (row.decision === 'accepted') {
      insist(
        Number.isSafeInteger(row.generation) &&
          Number(row.generation) > 1 &&
          row.code === 'accepted' &&
          approval.approvedCapUsd === raw.roots[0].full_cap &&
          !accepted.has(Number(row.generation)),
      );
      accepted.set(Number(row.generation), { approval, decidedAt: row.decided_at as string });
    } else insist(row.decision === 'rejected' && row.generation === null);
  }
  return accepted;
}

export function checkExperimentalSemanticTransition(row: Row, envelope: Row, attempt: Row): void {
  if (row.operation_type === 'resume_bound') {
    insist(
      same(envelope.arguments, {
        ownerPid: attempt.worker_pid,
        processIdentity: attempt.process_identity,
      }) &&
        attempt.worker_pid !== null &&
        attempt.process_identity !== null,
    );
  } else if (row.operation_type === 'resume_abandoned') {
    insist(
      same(envelope.arguments, {}) &&
        attempt.state === 'abandoned' &&
        row.created_at === attempt.ended_at,
    );
  }
}

export function checkExperimentalEnvelopeIdentity(row: Row, envelope: Row, attempt: Row): void {
  const unboundEvent =
    ['resume_admitted', 'resume_abandoned'].includes(String(row.operation_type)) ||
    (row.operation_type === 'error' && attempt.state === 'abandoned');
  insist(
    envelope.workerPid === (unboundEvent ? null : attempt.worker_pid) &&
      envelope.processIdentity === (unboundEvent ? null : attempt.process_identity),
  );
}
