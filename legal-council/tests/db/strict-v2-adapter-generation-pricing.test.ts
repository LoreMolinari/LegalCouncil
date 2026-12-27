import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { recordGenerationPricingEvidence } from '../../src/db/generation-pricing-evidence.js';
import { adaptStrictV2GenerationRawHistory } from '../../src/db/strict-v2-adapter-generations.js';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import {
  collectStrictV2RawHistory,
  collectStrictV2RawHistoryWithPricing,
} from '../../src/db/strict-v2-history.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import {
  adaptVerifiedStrictV2GenerationHistory,
  replayExperimentalPersistedStrictV2Generations,
} from '../../src/services/strict-v2-experimental.js';
import { strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from './strict-v2-accepted-fixture.js';

const binding = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};

function fixture(path = ':memory:') {
  const { db, input } = strictV2InitialFixture(path);
  publishAcceptedActorHistory(db, input);
  return db;
}

function recordEvidence(db: Database.Database): void {
  strictV2Write(db, () =>
    recordGenerationPricingEvidence(db, {
      rootId: 'root',
      generation: 1,
      evidence: { version: 'unexpected' },
    }),
  );
}

function readAdapters(db: Database.Database) {
  return [
    () => adaptVerifiedStrictV2GenerationHistory(db, 'root', binding),
    () => replayExperimentalPersistedStrictV2Generations(db, 'root'),
  ];
}

describe('generation replay pricing evidence', () => {
  it('preserves the legacy replay history and settlement hash without evidence', () => {
    const db = fixture();
    try {
      const raw = collectStrictV2RawHistory(db, 'root');
      expect(collectStrictV2RawHistoryWithPricing(db, 'root')).toEqual({
        history: raw,
        pricingEvidence: [],
      });
      const verified = adaptVerifiedStrictV2GenerationHistory(db, 'root', binding);
      const replayed = replayExperimentalPersistedStrictV2Generations(db, 'root');
      expect(verified.admissionAllowed).toBe(false);
      expect(replayed.admissionAllowed).toBe(false);
      expect(replayed.state.attempts).toEqual(verified.state.attempts);
      expect(strictV2Encode(verified.history).sha256).toBe(
        strictV2Encode(
          adaptStrictV2GenerationRawHistory(raw, 'root', binding, {
            replay: replayStrictV2Generations,
            verify: verifyStrictV2GenerationHistory,
          }).history,
        ).sha256,
      );
    } finally {
      db.close();
    }
  });

  it('rejects unmarked evidence in both adapters and an existing transaction', () => {
    const db = fixture();
    try {
      const before = collectStrictV2RawHistory(db, 'root');
      recordEvidence(db);
      expect(collectStrictV2RawHistory(db, 'root')).toEqual(before);
      for (const read of readAdapters(db)) {
        expect(read).toThrow(/Unmarked generation pricing evidence/);
        db.transaction(() => expect(read).toThrow(/Unmarked generation pricing evidence/))();
      }
    } finally {
      db.close();
    }
  });

  it.each([
    'DELETE FROM _migrations WHERE version = 19',
    'DROP TRIGGER strict_v2_generation_pricing_evidence_no_delete',
  ])('rejects an unavailable or altered v19 schema: %s', (change) => {
    const db = fixture();
    try {
      db.exec(change);
      for (const read of readAdapters(db)) expect(read).toThrow(/schema unavailable or invalid/);
    } finally {
      db.close();
    }
  });

  it('uses the caller snapshot even when another connection commits evidence', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-v2-generation-pricing-'));
    const path = join(directory, 'history.db');
    const reader = fixture(path);
    const writer = new Database(path);
    try {
      prepareStrictV2Writer(writer);
      reader
        .transaction(() => {
          reader.prepare('SELECT count(*) FROM strict_v2_roots').get();
          recordEvidence(writer);
          for (const read of readAdapters(reader)) expect(read().admissionAllowed).toBe(false);
        })
        .deferred();
      for (const read of readAdapters(reader))
        expect(read).toThrow(/Unmarked generation pricing evidence/);
    } finally {
      writer.close();
      reader.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
