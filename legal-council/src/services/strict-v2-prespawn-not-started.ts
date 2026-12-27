import type Database from 'better-sqlite3';
import { abandonStrictV2Prespawn } from '../db/strict-v2-prespawn-abandon.js';

export class StrictV2PrespawnNotStarted extends Error {
  constructor(cause: unknown) {
    super(
      cause instanceof Error
        ? `Strict v2 pre-spawn worker was not started: ${cause.message}`
        : 'Strict v2 pre-spawn worker was not started',
      { cause },
    );
  }
}

export function prepareStrictV2Prespawn<T>(prepare: () => T): T {
  try {
    return prepare();
  } catch (error) {
    throw new StrictV2PrespawnNotStarted(error);
  }
}

export function abandonStrictV2Unstarted(
  db: Database.Database,
  rootId: string,
  generation: number,
): boolean {
  try {
    abandonStrictV2Prespawn(db, rootId, generation);
    return true;
  } catch {
    return false;
  }
}
