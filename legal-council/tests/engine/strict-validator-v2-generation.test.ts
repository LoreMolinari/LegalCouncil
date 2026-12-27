import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { adaptVerifiedStrictV2History } from '../../src/db/strict-v2-adapter-validated.js';
import { replayStrictV2Event } from '../../src/engine/strict-validator-v2-replay.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import { strictV2Decode, strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import type {
  StrictV2Event,
  StrictV2History,
  StrictV2JournalEntry,
  StrictV2ReplayState,
  StrictV2Snapshot,
} from '../../src/types/strict-v2-history.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from '../db/strict-v2-accepted-fixture.js';

const binding = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};

function rewrite(
  history: StrictV2History,
  index: number,
  change: (entry: StrictV2JournalEntry) => void,
): void {
  for (let current = index; current < history.journal.length; current++) {
    const entry = strictV2Decode(history.journal[current]) as StrictV2JournalEntry;
    if (current === index) change(entry);
    entry.previousSha256 = current === 0 ? null : history.journal[current - 1].sha256;
    history.journal[current] = strictV2Encode(entry);
    history.operationReceipts[current].journalSha256 = history.journal[current].sha256;
  }
}

describe('strict v2 generation fencing', () => {
  it('rejects rehashed generation changes and unsupported admission after reopening persisted history', () => {
    const dir = mkdtempSync(join(tmpdir(), 'strict-v2-generation-'));
    const path = join(dir, 'history.db');
    const { db, input } = strictV2InitialFixture(path);
    try {
      publishAcceptedActorHistory(db, input);
      db.close();
      const reopened = new Database(path);
      try {
        const history = adaptVerifiedStrictV2History(reopened, 'root');
        expect(validateStrictV2History(history, binding).ok).toBe(true);
        for (const index of [0, 1, history.journal.length - 2, history.journal.length - 1]) {
          const changed = structuredClone(history);
          rewrite(changed, index, (entry) => {
            entry.generation = 2;
          });
          expect(validateStrictV2History(changed, binding).ok).toBe(false);
        }
        const admitted = structuredClone(history);
        const last = admitted.journal.at(-1)!;
        const entry = {
          version: 2,
          rootId: 'root',
          revision: admitted.journal.length + 1,
          generation: 2,
          operationId: 'admission',
          previousSha256: last.sha256,
          event: { type: 'admission' },
        };
        const bytes = strictV2Encode(entry);
        admitted.journal.push(bytes);
        admitted.operationReceipts.push({
          operationId: entry.operationId,
          journalSha256: bytes.sha256,
        });
        admitted.root.revision++;
        expect(validateStrictV2History(admitted, binding).ok).toBe(false);
      } finally {
        reopened.close();
      }
    } finally {
      if (db.open) db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['drain', 'error'] as const)(
    'rejects %s from a stale or future generation in the replay seam',
    (kind) => {
      const { db, input } = strictV2InitialFixture();
      db.close();
      const snapshot = input.snapshot as StrictV2Snapshot;
      const makeState = (): StrictV2ReplayState => ({
        snapshot,
        children: new Map(input.checkpoints.map((checkpoint) => [checkpoint.childId, checkpoint])),
        attempts: [
          {
            rootId: 'root',
            generation: 2,
            ownerPid: 99,
            processIdentity: 'owner',
            state: kind === 'drain' ? 'active' : 'drained',
          },
        ],
        calls: [],
        costs: [],
        transcripts: [],
        outcomes: [],
        capRefused: false,
        status: 'running',
      });
      const event: StrictV2Event =
        kind === 'drain'
          ? { type: 'drain', ownerPid: 99, processIdentity: 'owner', state: 'drained' }
          : { type: 'error' };
      for (const generation of [1, 3]) {
        expect(() => replayStrictV2Event(makeState(), event, generation)).toThrow();
      }
      expect(() => replayStrictV2Event(makeState(), event, 2)).not.toThrow();
    },
  );
});
