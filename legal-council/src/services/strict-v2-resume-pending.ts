import { canonicalJson } from '../db/strict-v2-canonical.js';
import type { StrictV2Decision } from '../db/strict-v2-decisions.js';
import { ServiceError } from './errors.js';
import type Database from 'better-sqlite3';
import { claimStrictV2StartupIntent } from '../db/strict-v2-startup-intent.js';

type Terms = StrictV2Decision['approval'];

const pending = new Map<string, Terms>();

export function inspectStrictV2PendingResume(key: string, terms: Terms): boolean {
  const unresolved = pending.get(key);
  if (unresolved && canonicalJson(unresolved) !== canonicalJson(terms))
    throw new ServiceError(
      'conflict',
      'Resume outcome is unknown; retain the original request and approval',
    );
  return unresolved !== undefined;
}

function claimStrictV2PendingResume(key: string, terms: Terms): void {
  if (pending.has(key))
    throw new ServiceError(
      'conflict',
      'Resume outcome is unknown; retain the original request and approval',
    );
  pending.set(key, terms);
}

export function claimDurableStrictV2PendingResume(
  db: Database.Database,
  key: string,
  terms: Terms,
): string {
  claimStrictV2PendingResume(key, terms);
  try {
    return claimStrictV2StartupIntent(db, terms);
  } catch (error) {
    releaseStrictV2PendingResume(key, terms);
    if (error instanceof Error && /unresolved|already decided/.test(error.message))
      throw new ServiceError('conflict', error.message, { cause: error });
    throw error;
  }
}

export function releaseStrictV2PendingResume(key: string, terms: Terms): void {
  if (pending.get(key) === terms) pending.delete(key);
}

export function releaseRefusedStrictV2PendingResume(key: string, terms: Terms): void {
  const unresolved = pending.get(key);
  if (unresolved && canonicalJson(unresolved) === canonicalJson(terms)) pending.delete(key);
}
