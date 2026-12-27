import { createHash, timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';
import { STRICT_V2_VERSION16_EXPECTATIONS } from './strict-v2-attempt-migration.js';
import { canonicalJsonSha256 } from './strict-v2-canonical.js';
import { strictV2Write } from './strict-v2-connection.js';
import {
  assertStrictV2ExecutionClaim,
  type StrictV2ExecutionClaim,
} from './strict-v2-execution-claim.js';
import { appendStrictV2Event } from './strict-v2-journal.js';
import { assertStrictV2VersionedSchema } from './strict-v2-versioned-schema.js';
import { verifyWorkerLease } from './strict-v2-worker-context.js';

interface Binding {
  rootId: string;
  generation: number;
  capability: string;
  processIdentity: string;
}

interface Attempt {
  worker_pid: number | null;
  process_identity: string | null;
  handshake_nonce_id: string;
  state: string;
  capability_sha256: string;
}

function validIdentity(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512;
}

function verifyCapability(attempt: Attempt, capability: string): void {
  if (!/^[a-f0-9]{64}$/.test(capability) || !/^[a-f0-9]{64}$/.test(attempt.capability_sha256))
    throw new Error('Invalid strict v2 spawn capability');
  const actual = createHash('sha256').update(capability).digest();
  if (!timingSafeEqual(actual, Buffer.from(attempt.capability_sha256, 'hex')))
    throw new Error('Invalid strict v2 spawn capability');
}

function unboundAttempt(db: Database.Database, input: Binding): Attempt {
  const attempt = db
    .prepare(
      `SELECT attempt.worker_pid, attempt.process_identity, attempt.handshake_nonce_id,
                attempt.state, capability.capability_sha256
         FROM main.strict_v2_roots root
         JOIN main.strict_v2_attempts attempt ON attempt.root_id = root.root_id
           AND attempt.generation = root.active_generation
         JOIN main.strict_v2_spawn_capabilities capability ON capability.root_id = attempt.root_id
           AND capability.generation = attempt.generation
         WHERE root.root_id = ? AND root.active_generation = ?`,
    )
    .get(input.rootId, input.generation) as Attempt | undefined;
  if (
    !attempt ||
    attempt.state !== 'unbound' ||
    attempt.worker_pid !== null ||
    attempt.process_identity !== null
  )
    throw new Error('Strict v2 unbound attempt unavailable');
  verifyCapability(attempt, input.capability);
  return attempt;
}

function persistBinding(db: Database.Database, input: Binding, attempt: Attempt): void {
  const boundAt = new Date().toISOString();
  const changed = db
    .prepare(
      `UPDATE main.strict_v2_attempts SET worker_pid = ?, process_identity = ?, state = 'active'
         WHERE root_id = ? AND generation = ? AND state = 'unbound'
           AND worker_pid IS NULL AND process_identity IS NULL`,
    )
    .run(process.pid, input.processIdentity, input.rootId, input.generation);
  if (changed.changes !== 1) throw new Error('Strict v2 binding conflict');
  const root = db
    .prepare(
      `UPDATE main.runs SET owner_pid = ?, heartbeat_at = ?
         WHERE id = ? AND parent_run_id IS NULL AND status = 'running' AND owner_pid IS NULL
           AND cost_cap_usd = (SELECT full_cap FROM main.strict_v2_roots WHERE root_id = ?)`,
    )
    .run(process.pid, boundAt, input.rootId, input.rootId);
  if (root.changes !== 1) throw new Error('Strict v2 reservation binding conflict');
  db.prepare(
    `INSERT INTO main.strict_v2_spawn_capability_bindings
        (root_id, generation, worker_pid, process_identity, bound_at) VALUES (?, ?, ?, ?, ?)`,
  ).run(input.rootId, input.generation, process.pid, input.processIdentity, boundAt);
  const event = appendStrictV2Event(
    db,
    {
      rootId: input.rootId,
      generation: input.generation,
      workerPid: process.pid,
      processIdentity: input.processIdentity,
      handshakeNonceId: attempt.handshake_nonce_id,
      operationId: `resume-bound-v2:${canonicalJsonSha256([input.rootId, input.generation])}`,
      kind: 'resume_bound',
      arguments: { ownerPid: process.pid, processIdentity: input.processIdentity },
      createdAt: boundAt,
    },
    null,
  );
  if (event.replayed) throw new Error('Strict v2 binding replay rejected');
}

/**
 * Bind an admitted generation to this process. The caller must already hold the
 * cooperative execution claim and keep it through drain; this primitive does not
 * authenticate process identity or authorize a provider call.
 */
export function bindStrictV2Prespawn(
  db: Database.Database,
  input: Binding,
  claim: StrictV2ExecutionClaim,
): { handshakeNonceId: string } {
  if (
    !input ||
    !validIdentity(input.rootId) ||
    !validIdentity(input.processIdentity) ||
    !Number.isSafeInteger(input.generation) ||
    input.generation < 2 ||
    !claim ||
    typeof claim !== 'object'
  )
    throw new Error('Invalid strict v2 binding');
  return strictV2Write(db, () => {
    assertStrictV2ExecutionClaim(claim, db, input.rootId);
    if (assertStrictV2VersionedSchema(db, STRICT_V2_VERSION16_EXPECTATIONS) < 17)
      throw new Error('Strict v2 pre-spawn schema unavailable');
    const attempt = unboundAttempt(db, input);
    persistBinding(db, input, attempt);
    verifyWorkerLease(
      {
        db,
        generation: input.generation,
        processIdentity: input.processIdentity,
        handshakeNonceId: attempt.handshake_nonce_id,
      },
      {
        pid: process.pid,
        processIdentity: input.processIdentity,
        handshakeId: attempt.handshake_nonce_id,
      },
      { rootId: input.rootId, epoch: input.generation },
    );
    assertStrictV2ExecutionClaim(claim, db, input.rootId);
    return { handshakeNonceId: attempt.handshake_nonce_id };
  });
}
