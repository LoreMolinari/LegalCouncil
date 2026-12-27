import { decodeBlob, insist } from './strict-v2-adapter-decode.js';
import type { collectStrictV2RawHistory } from './strict-v2-history.js';

type RawHistory = ReturnType<typeof collectStrictV2RawHistory>;
type Row = Record<string, unknown>;

function one(rows: Row[], generation: unknown): Row | undefined {
  const matches = rows.filter((row) => row.generation === generation);
  insist(matches.length <= 1, 'Invalid strict v2 spawn evidence');
  return matches[0];
}

function checkBinding(binding: Row, bound: Row, attempt: Row, abandoned: Row | undefined): void {
  const envelope = decodeBlob(bound.arguments_bytes as Buffer, bound.arguments_sha256 as string);
  insist(
    envelope && typeof envelope === 'object' && !Array.isArray(envelope),
    'Invalid strict v2 spawn binding evidence',
  );
  const args = (envelope as Row).arguments;
  insist(
    args && typeof args === 'object' && !Array.isArray(args),
    'Invalid strict v2 spawn binding evidence',
  );
  insist(
    !abandoned &&
      Number.isSafeInteger(binding.worker_pid) &&
      Number(binding.worker_pid) > 0 &&
      typeof binding.process_identity === 'string' &&
      binding.process_identity.length > 0 &&
      binding.worker_pid === attempt.worker_pid &&
      binding.process_identity === attempt.process_identity &&
      binding.worker_pid === (args as Row).ownerPid &&
      binding.process_identity === (args as Row).processIdentity &&
      typeof binding.bound_at === 'string' &&
      binding.bound_at.length > 0 &&
      binding.bound_at === bound.created_at,
    'Invalid strict v2 spawn binding evidence',
  );
}

export function checkStrictV2SpawnEvidence(raw: RawHistory, rootId: string): void {
  const semantic = raw.journal.filter((row) =>
    ['resume_admitted', 'resume_bound', 'resume_abandoned'].includes(String(row.operation_type)),
  );
  for (const row of [...raw.spawnCapabilities, ...raw.spawnBindings]) {
    insist(
      row.root_id === rootId &&
        Number.isSafeInteger(row.generation) &&
        Number(row.generation) > 1 &&
        raw.attempts.some(
          (attempt) => attempt.root_id === rootId && attempt.generation === row.generation,
        ),
      'Invalid strict v2 spawn evidence',
    );
  }
  for (const attempt of raw.attempts) {
    const generation = attempt.generation;
    const capability = one(raw.spawnCapabilities, generation);
    const binding = one(raw.spawnBindings, generation);
    const admitted = one(
      semantic.filter((row) => row.operation_type === 'resume_admitted'),
      generation,
    );
    const bound = one(
      semantic.filter((row) => row.operation_type === 'resume_bound'),
      generation,
    );
    const abandoned = one(
      semantic.filter((row) => row.operation_type === 'resume_abandoned'),
      generation,
    );
    insist(Boolean(capability) === Boolean(admitted), 'Invalid strict v2 spawn admission evidence');
    insist(Boolean(binding) === Boolean(bound), 'Invalid strict v2 spawn binding evidence');
    if (!capability) {
      insist(!binding && !abandoned, 'Invalid strict v2 spawn evidence');
      continue;
    }
    insist(
      typeof capability.capability_sha256 === 'string' &&
        /^[0-9a-f]{64}$/.test(capability.capability_sha256) &&
        typeof capability.created_at === 'string' &&
        capability.created_at.length > 0 &&
        capability.created_at === admitted?.created_at &&
        capability.created_at === attempt.started_at,
      'Invalid strict v2 spawn admission evidence',
    );
    if (binding && bound) checkBinding(binding, bound, attempt, abandoned);
  }
  insist(
    semantic.every((row) => raw.attempts.some((attempt) => attempt.generation === row.generation)),
    'Invalid strict v2 spawn evidence',
  );
}
