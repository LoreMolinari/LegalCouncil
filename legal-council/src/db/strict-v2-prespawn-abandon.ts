import type Database from 'better-sqlite3';
import { STRICT_V2_VERSION16_EXPECTATIONS } from './strict-v2-attempt-migration.js';
import { canonicalJsonSha256 } from './strict-v2-canonical.js';
import { assertStrictV2Transaction, strictV2Write } from './strict-v2-connection.js';
import { appendStrictV2PrespawnEvent } from './strict-v2-prespawn-journal.js';
import { assertStrictV2VersionedSchema } from './strict-v2-versioned-schema.js';

/**
 * Revoke an unbound generation while retaining its full reservation. This
 * serializes against binding; it does not prove a spawned process has exited.
 */
export function abandonStrictV2Prespawn(
  db: Database.Database,
  rootId: string,
  generation: number,
): void {
  if (
    typeof rootId !== 'string' ||
    !rootId ||
    rootId.length > 512 ||
    !Number.isSafeInteger(generation) ||
    generation < 2
  )
    throw new Error('Invalid strict v2 abandonment');
  strictV2Write(db, () => abandonStrictV2PrespawnInTransaction(db, rootId, generation));
}

export function abandonStrictV2PrespawnInTransaction(
  db: Database.Database,
  rootId: string,
  generation: number,
): void {
  assertStrictV2Transaction(db);
  if (
    typeof rootId !== 'string' ||
    !rootId ||
    rootId.length > 512 ||
    !Number.isSafeInteger(generation) ||
    generation < 2
  )
    throw new Error('Invalid strict v2 abandonment');
  if (assertStrictV2VersionedSchema(db, STRICT_V2_VERSION16_EXPECTATIONS) < 17)
    throw new Error('Strict v2 pre-spawn schema unavailable');
  const attempt = db
    .prepare(
      `SELECT attempt.handshake_nonce_id FROM main.strict_v2_roots root
         JOIN main.strict_v2_attempts attempt ON attempt.root_id = root.root_id
           AND attempt.generation = root.active_generation
         JOIN main.strict_v2_spawn_capabilities capability ON capability.root_id = attempt.root_id
           AND capability.generation = attempt.generation
         JOIN main.runs run ON run.id = root.root_id
         WHERE root.root_id = ? AND root.active_generation = ? AND attempt.state = 'unbound'
           AND attempt.worker_pid IS NULL AND attempt.process_identity IS NULL
           AND run.status = 'running' AND run.owner_pid IS NULL AND run.parent_run_id IS NULL
           AND run.cost_cap_usd = root.full_cap`,
    )
    .get(rootId, generation) as { handshake_nonce_id: string } | undefined;
  if (!attempt) throw new Error('Strict v2 unbound attempt unavailable');
  const endedAt = new Date().toISOString();
  const changed = db
    .prepare(
      `UPDATE main.strict_v2_attempts SET state = 'abandoned', ended_at = ?
         WHERE root_id = ? AND generation = ? AND state = 'unbound'`,
    )
    .run(endedAt, rootId, generation);
  if (changed.changes !== 1) throw new Error('Strict v2 abandonment conflict');
  appendStrictV2PrespawnEvent(db, {
    rootId,
    generation,
    handshakeNonceId: attempt.handshake_nonce_id,
    operationId: `resume-abandoned-v2:${canonicalJsonSha256([rootId, generation])}`,
    kind: 'resume_abandoned',
    arguments: {},
    createdAt: endedAt,
  });
}
