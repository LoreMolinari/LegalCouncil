import type Database from 'better-sqlite3';

export function verifyStrictV2PrespawnObservedBinding(
  db: Database.Database,
  evidence: {
    rootId: string;
    generation: number;
    pid: number;
    processIdentity: string;
    handshakeId: string;
  },
): string {
  const row = db
    .prepare(
      `SELECT attempt.handshake_nonce_id
       FROM main.strict_v2_roots root
       JOIN main.strict_v2_attempts attempt ON attempt.root_id = root.root_id
         AND attempt.generation = root.active_generation
       JOIN main.strict_v2_spawn_capability_bindings binding ON binding.root_id = attempt.root_id
         AND binding.generation = attempt.generation
       WHERE root.root_id = ? AND root.active_generation = ?
         AND attempt.worker_pid = ? AND attempt.process_identity = ?
         AND binding.worker_pid = attempt.worker_pid
         AND binding.process_identity = attempt.process_identity
         AND attempt.state IN ('active', 'drained')`,
    )
    .get(evidence.rootId, evidence.generation, evidence.pid, evidence.processIdentity) as
    { handshake_nonce_id: unknown } | undefined;
  if (
    !row ||
    typeof row.handshake_nonce_id !== 'string' ||
    !row.handshake_nonce_id ||
    row.handshake_nonce_id === evidence.handshakeId
  )
    throw new Error('Strict v2 persisted binding unavailable');
  return row.handshake_nonce_id;
}
