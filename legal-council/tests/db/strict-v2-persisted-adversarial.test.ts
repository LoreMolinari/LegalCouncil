import { describe, expect, it } from 'vitest';
import { adaptStrictV2RawHistory } from '../../src/db/strict-v2-adapter.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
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

describe('persisted strict-v2 adversarial projections', () => {
  it.each([
    ['changed cost', "UPDATE cost_events SET cost_usd = 0 WHERE id = 'call'"],
    ['changed transcript', "UPDATE transcripts SET content = 'forged' WHERE id = 'strict:call'"],
    ['missing cost', "DELETE FROM cost_events WHERE id = 'call'"],
    ['missing transcript', "DELETE FROM transcripts WHERE id = 'strict:call'"],
  ])('rejects %s on an otherwise accepted persisted history', (_name, sql) => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      expect(validateStrictV2History(adaptStrictV2RawHistory(db, 'root'), binding).ok).toBe(true);
      expect(db.prepare(sql).run().changes).toBe(1);
      expect(validateStrictV2History(adaptStrictV2RawHistory(db, 'root'), binding).ok).toBe(false);
    } finally {
      db.close();
    }
  });

  it('rejects an extra child even with a matching rehashed checkpoint', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      expect(validateStrictV2History(adaptStrictV2RawHistory(db, 'root'), binding).ok).toBe(true);
      db.exec("INSERT INTO runs (id, case_id, parent_run_id) VALUES ('ghost', 'case', 'root')");
      const checkpoint = strictV2Encode({ ...input.checkpoints[0], childId: 'ghost' });
      db.prepare(
        `INSERT INTO strict_v2_checkpoints
        (root_id, child_id, child_revision, checkpoint_bytes, checkpoint_sha256)
        VALUES ('root', 'ghost', 1, ?, ?)`,
      ).run(Buffer.from(checkpoint.json), checkpoint.sha256);
      expect(validateStrictV2History(adaptStrictV2RawHistory(db, 'root'), binding).ok).toBe(false);
    } finally {
      db.close();
    }
  });

  it('rejects an extra persisted child without a checkpoint', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      expect(validateStrictV2History(adaptStrictV2RawHistory(db, 'root'), binding).ok).toBe(true);
      db.exec("INSERT INTO runs (id, case_id, parent_run_id) VALUES ('ghost', 'case', 'root')");
      expect(() => adaptStrictV2RawHistory(db, 'root')).toThrow(/run family\/checkpoint mismatch/);
    } finally {
      db.close();
    }
  });
});
