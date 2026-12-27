import type Database from 'better-sqlite3';

export interface StrictV2SettlementLease {
  rootId: string;
  generation: number;
  workerPid: number;
  processIdentity: string;
  handshakeNonceId: string;
}

export function validStrictV2SettlementRoot(
  rootId: string,
  validate: unknown,
  db: Database.Database,
): boolean {
  return (
    typeof rootId === 'string' &&
    rootId.length > 0 &&
    rootId.length <= 512 &&
    typeof validate === 'function' &&
    !db.inTransaction
  );
}

export function validStrictV2SettlementLease(
  db: Database.Database,
  lease: StrictV2SettlementLease,
  validate: unknown,
  requireDeadWorker: boolean,
): boolean {
  return (
    !!lease &&
    validStrictV2SettlementRoot(lease.rootId, validate, db) &&
    Number.isSafeInteger(lease.generation) &&
    lease.generation > 0 &&
    Number.isSafeInteger(lease.workerPid) &&
    lease.workerPid > 0 &&
    (!requireDeadWorker || lease.workerPid !== process.pid) &&
    [lease.processIdentity, lease.handshakeNonceId].every(
      (value) => typeof value === 'string' && value.length > 0 && value.length <= 512,
    ) &&
    (!requireDeadWorker ||
      ['wal', 'delete', 'truncate', 'persist'].includes(
        String(db.pragma('main.journal_mode', { simple: true })).toLowerCase(),
      ))
  );
}

export function releaseStrictV2SettlementClaim(
  claim: { release(): void },
  succeeded: boolean,
  failure: unknown,
): unknown {
  try {
    claim.release();
  } catch (error) {
    if (!succeeded) failure ??= error;
  }
  return failure;
}
