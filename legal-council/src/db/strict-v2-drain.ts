import type Database from 'better-sqlite3';
import { canonicalJsonSha256 } from './strict-v2-canonical.js';
import { strictV2Write } from './strict-v2-connection.js';
import { appendStrictV2Event } from './strict-v2-journal.js';
import { verifyWorkerLease } from './strict-v2-worker-context.js';

export interface StrictV2Drain {
  rootId: string;
  generation: number;
  workerPid: number;
  processIdentity: string;
  handshakeNonceId: string;
  transportDrained: true;
}

function assertActiveDrainLease(db: Database.Database, input: StrictV2Drain): void {
  if (
    !input ||
    input.transportDrained !== true ||
    input.workerPid !== process.pid ||
    !Number.isSafeInteger(input.generation) ||
    input.generation <= 0 ||
    ![input.rootId, input.processIdentity, input.handshakeNonceId].every(
      (value) => typeof value === 'string' && value.length > 0 && value.length <= 512,
    )
  )
    throw new Error('Invalid strict v2 drain confirmation');

  const attempt = db
    .prepare(
      `SELECT a.state, a.ended_at FROM main.strict_v2_roots r
         JOIN main.strict_v2_attempts a
           ON a.root_id = r.root_id AND a.generation = r.active_generation
         WHERE r.root_id = ? AND a.generation = ? AND a.worker_pid = ?
           AND a.process_identity = ? AND a.handshake_nonce_id = ?`,
    )
    .get(
      input.rootId,
      input.generation,
      input.workerPid,
      input.processIdentity,
      input.handshakeNonceId,
    ) as { state: unknown; ended_at: unknown } | undefined;
  if (!attempt || attempt.state !== 'active' || attempt.ended_at !== null)
    throw new Error('Strict v2 drain lease unavailable');

  verifyWorkerLease(
    {
      db,
      generation: input.generation,
      processIdentity: input.processIdentity,
      handshakeNonceId: input.handshakeNonceId,
    },
    {
      pid: input.workerPid,
      processIdentity: input.processIdentity,
      handshakeId: input.handshakeNonceId,
    },
    { rootId: input.rootId, epoch: input.generation },
  );
}

/**
 * Publish the caller's confirmation that its transport has drained. This primitive
 * cannot independently verify transport activity and does not settle the root.
 * The caller must stop dispatch and await all transport work before invoking it.
 */
export function publishStrictV2Drain(
  db: Database.Database,
  input: StrictV2Drain,
  assertOwnership?: () => void,
): void {
  strictV2Write(db, () => {
    assertOwnership?.();
    assertActiveDrainLease(db, input);
    const endedAt = new Date().toISOString();
    const operationId = `drain-v2:${canonicalJsonSha256([input.rootId, input.generation])}`;
    const publication = appendStrictV2Event(
      db,
      {
        rootId: input.rootId,
        generation: input.generation,
        workerPid: input.workerPid,
        processIdentity: input.processIdentity,
        handshakeNonceId: input.handshakeNonceId,
        operationId,
        kind: 'drain',
        arguments: { state: 'drained' },
        createdAt: endedAt,
      },
      null,
    );
    if (publication.replayed) throw new Error('Strict v2 drain replay rejected');

    for (const [previous, next] of [
      ['active', 'draining'],
      ['draining', 'drained'],
    ] as const) {
      const changed = db
        .prepare(
          `UPDATE main.strict_v2_attempts SET state = ?, ended_at = ?
           WHERE root_id = ? AND generation = ? AND worker_pid = ? AND process_identity = ?
             AND handshake_nonce_id = ? AND state = ? AND ended_at IS NULL
             AND EXISTS (SELECT 1 FROM main.strict_v2_roots
               WHERE root_id = ? AND active_generation = ?)`,
        )
        .run(
          next,
          next === 'drained' ? endedAt : null,
          input.rootId,
          input.generation,
          input.workerPid,
          input.processIdentity,
          input.handshakeNonceId,
          previous,
          input.rootId,
          input.generation,
        );
      if (changed.changes !== 1) throw new Error('Strict v2 drain transition conflict');
    }
    assertOwnership?.();
  });
}
