import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, statSync } from 'node:fs';

export interface StrictV2ExecutionClaim {
  readonly databaseIdentity: string;
  assertHeld(): void;
  release(): void;
}

const retainedKey = Symbol.for('legal-council.strict-v2.retained-execution-claims.v1');
const shared = globalThis as typeof globalThis & {
  [retainedKey]?: Set<StrictV2ExecutionClaim>;
};
const retained = (shared[retainedKey] ??= new Set<StrictV2ExecutionClaim>());
const claimsKey = Symbol.for('legal-council.strict-v2.execution-claim-keys.v1');
const sharedClaims = globalThis as typeof globalThis & {
  [claimsKey]?: Set<string>;
};
const claimedKeys = (sharedClaims[claimsKey] ??= new Set<string>());
const claimBindingsKey = Symbol.for('legal-council.strict-v2.execution-claim-bindings.v1');
const sharedBindings = globalThis as typeof globalThis & {
  [claimBindingsKey]?: WeakMap<StrictV2ExecutionClaim, { db: Database.Database; rootId: string }>;
};
const claimBindings = (sharedBindings[claimBindingsKey] ??= new WeakMap());

export function assertStrictV2ExecutionClaim(
  claim: StrictV2ExecutionClaim,
  db: Database.Database,
  rootId: string,
): void {
  const binding = claimBindings.get(claim);
  if (!binding || binding.db !== db || binding.rootId !== rootId || !retained.has(claim))
    throw new Error('Strict v2 execution claim does not match');
  claim.assertHeld();
}

/**
 * Resolve the canonical pathname shared by cooperating connections, rejecting hard links.
 * This does not establish the identity of an already-open file after pathname replacement.
 */
function strictV2ExecutionDatabaseIdentity(db: Database.Database): string {
  if (!db.open || db.inTransaction) throw new Error('Strict v2 execution claim unavailable');
  const name = db.name;
  if (!name || name === ':memory:') throw new Error('Strict v2 execution requires a file database');
  const path = realpathSync(name);
  const file = statSync(path);
  if (!file.isFile() || file.nlink !== 1)
    throw new Error('Strict v2 execution requires a uniquely linked database file');
  return path;
}

function fileIdentity(path: string): string {
  const file = lstatSync(path, { bigint: true });
  if (!file.isFile() || file.nlink !== 1n)
    throw new Error('Strict v2 execution requires a uniquely linked regular file');
  return `${file.dev}:${file.ino}`;
}

function assertClaimIdentity(
  db: Database.Database,
  lock: Database.Database,
  path: string,
  lockPath: string,
  databaseFileIdentity: string,
  lockFileIdentity: string,
): void {
  if (
    !lock.open ||
    !lock.inTransaction ||
    !db.open ||
    realpathSync(db.name) !== path ||
    fileIdentity(path) !== databaseFileIdentity ||
    fileIdentity(lockPath) !== lockFileIdentity
  )
    throw new Error('Strict v2 execution claim identity changed');
}

export function strictV2ExecutionGuardKey(db: Database.Database, rootId: string): string {
  if (typeof rootId !== 'string' || !rootId || rootId.length > 512 || rootId.trim() !== rootId)
    throw new Error('Invalid strict v2 execution root');
  return JSON.stringify([strictV2ExecutionDatabaseIdentity(db), rootId]);
}

/**
 * Hold a per-root SQLite sidecar write lock for an experimental worker. Sidecars are
 * not removed on release or crash. Once an identity or lock check fails, the claim
 * stays invalid and retained even if the pathname is restored. These checks do not
 * fence replacement races or establish an already-open database's identity.
 */
export function claimStrictV2Execution(
  db: Database.Database,
  rootId: string,
): StrictV2ExecutionClaim {
  const path = strictV2ExecutionDatabaseIdentity(db);
  const key = strictV2ExecutionGuardKey(db, rootId);
  if (key !== JSON.stringify([path, rootId]))
    throw new Error('Strict v2 execution database identity changed');
  if (claimedKeys.has(key)) throw new Error('Strict v2 execution claim unavailable');
  const databaseFileIdentity = fileIdentity(path);
  const rootHash = createHash('sha256').update(JSON.stringify(rootId), 'utf8').digest('hex');
  const lockPath = `${path}.strict-v2-execution-${rootHash}.lock`;
  const lock = new Database(lockPath, { timeout: 0 });
  try {
    lock.exec('BEGIN IMMEDIATE');
    const lockFileIdentity = fileIdentity(lockPath);
    if (
      strictV2ExecutionGuardKey(db, rootId) !== key ||
      fileIdentity(path) !== databaseFileIdentity
    )
      throw new Error('Strict v2 execution database identity changed');
    let state: 'held' | 'lost' | 'released' = 'held';
    const claim: StrictV2ExecutionClaim = {
      databaseIdentity: path,
      assertHeld() {
        if (state !== 'held') throw new Error('Strict v2 execution claim lost');
        try {
          assertClaimIdentity(db, lock, path, lockPath, databaseFileIdentity, lockFileIdentity);
        } catch (error) {
          state = 'lost';
          throw error;
        }
      },
      release() {
        if (state === 'released') throw new Error('Strict v2 execution claim already released');
        claim.assertHeld();
        try {
          lock.exec('ROLLBACK');
          lock.close();
        } catch (error) {
          state = 'lost';
          throw error;
        }
        state = 'released';
        retained.delete(claim);
        claimedKeys.delete(key);
      },
    };
    Object.freeze(claim);
    claimBindings.set(claim, { db, rootId });
    retained.add(claim);
    claimedKeys.add(key);
    return claim;
  } catch (error) {
    lock.close();
    throw error;
  }
}
