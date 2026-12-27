import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, statSync } from 'node:fs';

export interface StrictV2ParentClaim {
  readonly databaseIdentity: string;
  assertHeld(): void;
  release(): void;
}

export class StrictV2ParentClaimBusy extends Error {
  constructor() {
    super('Strict v2 parent claim unavailable');
  }
}

const retainedKey = Symbol.for('legal-council.strict-v2.parent-claims.v1');
const shared = globalThis as typeof globalThis & {
  [retainedKey]?: Set<StrictV2ParentClaim>;
};
const retained = (shared[retainedKey] ??= new Set<StrictV2ParentClaim>());
const claimsKey = Symbol.for('legal-council.strict-v2.parent-claim-keys.v1');
const sharedClaims = globalThis as typeof globalThis & { [claimsKey]?: Set<string> };
const claimedKeys = (sharedClaims[claimsKey] ??= new Set<string>());
const bindingsKey = Symbol.for('legal-council.strict-v2.parent-claim-bindings.v1');
const sharedBindings = globalThis as typeof globalThis & {
  [bindingsKey]?: WeakMap<StrictV2ParentClaim, { db: Database.Database; rootId: string }>;
};
const bindings = (sharedBindings[bindingsKey] ??= new WeakMap());

function identity(path: string): string {
  const file = lstatSync(path, { bigint: true });
  if (!file.isFile() || file.nlink !== 1n)
    throw new Error('Strict v2 parent claim requires uniquely linked files');
  return `${file.dev}:${file.ino}`;
}

export function assertStrictV2ParentClaim(
  claim: StrictV2ParentClaim,
  db: Database.Database,
  rootId: string,
): void {
  const binding = bindings.get(claim);
  if (!binding || binding.db !== db || binding.rootId !== rootId || !retained.has(claim))
    throw new Error('Strict v2 parent claim does not match');
  claim.assertHeld();
}

export function claimStrictV2Parent(db: Database.Database, rootId: string): StrictV2ParentClaim {
  if (
    !db.open ||
    db.inTransaction ||
    !db.name ||
    db.name === ':memory:' ||
    typeof rootId !== 'string' ||
    !rootId ||
    rootId.length > 512 ||
    rootId.trim() !== rootId
  )
    throw new Error('Strict v2 parent claim unavailable');
  const path = realpathSync(db.name);
  const file = statSync(path);
  if (!file.isFile() || file.nlink !== 1)
    throw new Error('Strict v2 parent claim requires a uniquely linked database');
  const key = JSON.stringify([path, rootId]);
  if (claimedKeys.has(key)) throw new StrictV2ParentClaimBusy();
  const databaseIdentity = identity(path);
  const rootHash = createHash('sha256').update(JSON.stringify(rootId), 'utf8').digest('hex');
  const lockPath = `${path}.strict-v2-parent-${rootHash}.lock`;
  const lock = new Database(lockPath, { timeout: 0 });
  try {
    lock.exec('BEGIN IMMEDIATE');
    const lockIdentity = identity(lockPath);
    if (realpathSync(db.name) !== path || identity(path) !== databaseIdentity)
      throw new Error('Strict v2 parent claim database identity changed');
    return retainClaim(db, rootId, lock, { path, key, databaseIdentity, lockPath, lockIdentity });
  } catch (error) {
    lock.close();
    if (error instanceof Database.SqliteError && error.code === 'SQLITE_BUSY')
      throw new StrictV2ParentClaimBusy();
    throw error;
  }
}

function retainClaim(
  db: Database.Database,
  rootId: string,
  lock: Database.Database,
  files: {
    path: string;
    key: string;
    databaseIdentity: string;
    lockPath: string;
    lockIdentity: string;
  },
): StrictV2ParentClaim {
  let state: 'held' | 'lost' | 'released' = 'held';
  const claim: StrictV2ParentClaim = {
    databaseIdentity: files.path,
    assertHeld() {
      if (state !== 'held') throw new Error('Strict v2 parent claim lost');
      try {
        if (
          !lock.open ||
          !lock.inTransaction ||
          !db.open ||
          realpathSync(db.name) !== files.path ||
          identity(files.path) !== files.databaseIdentity ||
          identity(files.lockPath) !== files.lockIdentity
        )
          throw new Error('Strict v2 parent claim identity changed');
      } catch (error) {
        state = 'lost';
        throw error;
      }
    },
    release() {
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
      claimedKeys.delete(files.key);
    },
  };
  Object.freeze(claim);
  bindings.set(claim, { db, rootId });
  retained.add(claim);
  claimedKeys.add(files.key);
  return claim;
}
