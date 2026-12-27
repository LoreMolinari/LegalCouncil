import { describe, expect, it, vi } from 'vitest';
import { isDeepStrictEqual } from 'node:util';
import { deserialize, serialize } from 'node:v8';
import { validateJournalGenerationPricingEvidence } from '../../src/db/strict-v2-adapter-semantic-events.js';
import { recordGenerationPricingEvidence } from '../../src/db/generation-pricing-evidence.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { collectStrictV2RawHistoryWithPricing } from '../../src/db/strict-v2-history.js';
import { adaptStrictV2GenerationRawHistory } from '../../src/db/strict-v2-adapter-generations.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import type { GenerationPricingHistoryRecord } from '../../src/types/generation-pricing-history.js';
import { strictV2Decode, strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from './strict-v2-accepted-fixture.js';

const evidence = { version: 'test', rootId: 'root', generation: 1 };
const digest = strictV2Encode(evidence).sha256;
const binding = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};

type RawPricingHistory = ReturnType<typeof collectStrictV2RawHistoryWithPricing>;

function cloneRaw(raw: RawPricingHistory): RawPricingHistory {
  return {
    ...raw,
    history: {
      ...raw.history,
      journal: raw.history.journal.map((row) => ({ ...row })),
      operations: raw.history.operations.map((row) => ({ ...row })),
    },
  };
}

function fixture() {
  const { db, input } = strictV2InitialFixture();
  publishAcceptedActorHistory(db, input);
  const raw = collectStrictV2RawHistoryWithPricing(db, 'root');
  return { db, raw };
}

function mark(raw: RawPricingHistory, index: number, value: unknown = digest): void {
  const row = raw.history.journal[index];
  const envelope = strictV2Decode({
    json: (row.arguments_bytes as Buffer).toString('utf8'),
    sha256: row.arguments_sha256 as string,
  }) as { arguments: Record<string, unknown> };
  envelope.arguments.generationPricingSha256 = value;
  const encoded = strictV2Encode(envelope);
  row.arguments_bytes = Buffer.from(encoded.json);
  row.arguments_sha256 = encoded.sha256;
  const operation = raw.history.operations.find((item) => item.operation_id === row.operation_id);
  if (!operation) throw new Error('Missing operation');
  operation.arguments_bytes = Buffer.from(encoded.json);
  operation.arguments_sha256 = encoded.sha256;
}

function validate(raw: RawPricingHistory): GenerationPricingHistoryRecord[] {
  return validateJournalGenerationPricingEvidence(raw, 'root', () => true);
}

describe('journal-bound generation pricing preflight', () => {
  it('accepts legacy evidence-free histories without changing replay hashes', () => {
    const { db, raw } = fixture();
    try {
      const before = deserialize(serialize(raw.history));
      const validate = vi.fn(() => true);
      expect(validateJournalGenerationPricingEvidence(raw, 'root', validate)).toEqual([]);
      expect(validate).not.toHaveBeenCalled();
      expect(isDeepStrictEqual(raw.history, before)).toBe(true);
      const legacyReplayHash = strictV2Encode(
        adaptStrictV2GenerationRawHistory(raw.history, 'root', binding, {
          replay: replayStrictV2Generations,
          verify: verifyStrictV2GenerationHistory,
        }).history,
      ).sha256;
      validateJournalGenerationPricingEvidence(raw, 'root', () => true);
      expect(
        strictV2Encode(
          adaptStrictV2GenerationRawHistory(raw.history, 'root', binding, {
            replay: replayStrictV2Generations,
            verify: verifyStrictV2GenerationHistory,
          }).history,
        ).sha256,
      ).toBe(legacyReplayHash);
    } finally {
      db.close();
    }
  });

  it('binds marked evidence to the existing receipt and checks semantics without mutation', () => {
    const { db } = fixture();
    try {
      strictV2Write(db, () =>
        recordGenerationPricingEvidence(db, { rootId: 'root', generation: 1, evidence }),
      );
      const raw = collectStrictV2RawHistoryWithPricing(db, 'root');
      mark(raw, 0);
      const before = strictV2Encode(raw.history.journal.map((row) => row.arguments_sha256)).sha256;
      const validate = vi.fn(
        (value: Readonly<Record<string, unknown>>) =>
          strictV2Encode(value).json === strictV2Encode(evidence).json,
      );
      expect(validateJournalGenerationPricingEvidence(raw, 'root', validate)).toEqual([
        { rootId: 'root', generation: 1, evidence: strictV2Encode(evidence) },
      ]);
      expect(validate).toHaveBeenCalledWith(evidence, { rootId: 'root', generation: 1 });
      expect(strictV2Encode(raw.history.journal.map((row) => row.arguments_sha256)).sha256).toBe(
        before,
      );
      expect(() =>
        adaptStrictV2GenerationRawHistory(raw.history, 'root', binding, {
          replay: replayStrictV2Generations,
          verify: verifyStrictV2GenerationHistory,
        }),
      ).toThrow();
    } finally {
      db.close();
    }
  });

  it('rejects missing, mismatched, unmarked and semantically invalid evidence', () => {
    const { db, raw } = fixture();
    try {
      mark(raw, 0);
      expect(() => validateJournalGenerationPricingEvidence(raw, 'root', () => true)).toThrow(
        /Missing or mismatched/,
      );
      strictV2Write(db, () =>
        recordGenerationPricingEvidence(db, { rootId: 'root', generation: 1, evidence }),
      );
      const recorded = collectStrictV2RawHistoryWithPricing(db, 'root');
      expect(() => validateJournalGenerationPricingEvidence(recorded, 'root', () => true)).toThrow(
        /Unmarked/,
      );
      mark(recorded, 0, '0'.repeat(64));
      expect(() => validateJournalGenerationPricingEvidence(recorded, 'root', () => true)).toThrow(
        /Missing or mismatched/,
      );
      mark(recorded, 0);
      expect(() => validateJournalGenerationPricingEvidence(recorded, 'root', () => false)).toThrow(
        /semantics/,
      );
    } finally {
      db.close();
    }
  });

  it.each([null, '', 'A'.repeat(64), 'g'.repeat(64), 42])(
    'rejects a malformed digest: %s',
    (value) => {
      const { db, raw } = fixture();
      try {
        mark(raw, 0, value);
        expect(() => validateJournalGenerationPricingEvidence(raw, 'root', () => true)).toThrow(
          /marker/,
        );
      } finally {
        db.close();
      }
    },
  );

  it('rejects non-opening markers and receipt or envelope tampering', () => {
    const { db, raw } = fixture();
    try {
      const wrongEvent = cloneRaw(raw);
      mark(wrongEvent, 1);
      expect(() => validate(wrongEvent)).toThrow(/marker/);
      mark(raw, 0);
      const operation = raw.history.operations.find(
        (item) => item.operation_id === raw.history.journal[0].operation_id,
      );
      if (!operation) throw new Error('Missing operation');
      operation.arguments_sha256 = '0'.repeat(64);
      expect(() => validateJournalGenerationPricingEvidence(raw, 'root', () => true)).toThrow(
        /receipt/,
      );
    } finally {
      db.close();
    }
  });

  it('rejects marker removal, duplicate markers, foreign identities and corrupted evidence', () => {
    const { db } = fixture();
    try {
      strictV2Write(db, () =>
        recordGenerationPricingEvidence(db, { rootId: 'root', generation: 1, evidence }),
      );
      const raw = collectStrictV2RawHistoryWithPricing(db, 'root');
      mark(raw, 0);
      const wrongRoot = cloneRaw(raw);
      wrongRoot.history.journal[0].root_id = 'foreign';
      expect(() => validate(wrongRoot)).toThrow(/marker/);
      const duplicate = cloneRaw(raw);
      duplicate.history.journal.push({ ...duplicate.history.journal[0] });
      expect(() => validate(duplicate)).toThrow();
      const corrupt = {
        ...raw,
        pricingEvidence: [{ ...raw.pricingEvidence[0], evidence_sha256: '0'.repeat(64) }],
      };
      expect(() => validate(corrupt)).toThrow();
      const removed = collectStrictV2RawHistoryWithPricing(db, 'root');
      expect(() => validate(removed)).toThrow(/Unmarked/);
    } finally {
      db.close();
    }
  });

  it('rejects changed operations, non-null receipts and extra opening arguments', () => {
    const { db, raw } = fixture();
    try {
      mark(raw, 0);
      const row = raw.history.journal[0];
      const operationIndex = raw.history.operations.findIndex(
        (item) => item.operation_id === row.operation_id,
      );
      const changedIdentity = cloneRaw(raw);
      changedIdentity.history.operations[operationIndex].generation = 2;
      expect(() => validate(changedIdentity)).toThrow(/receipt/);
      const changedResult = cloneRaw(raw);
      const result = strictV2Encode({ accepted: true });
      changedResult.history.operations[operationIndex].result_bytes = Buffer.from(result.json);
      changedResult.history.operations[operationIndex].result_sha256 = result.sha256;
      expect(() => validate(changedResult)).toThrow();
      const extra = cloneRaw(raw);
      const envelope = strictV2Decode({
        json: (extra.history.journal[0].arguments_bytes as Buffer).toString('utf8'),
        sha256: extra.history.journal[0].arguments_sha256 as string,
      }) as { arguments: Record<string, unknown> };
      envelope.arguments.unexpected = true;
      const modified = strictV2Encode(envelope);
      extra.history.journal[0].arguments_bytes = Buffer.from(modified.json);
      extra.history.journal[0].arguments_sha256 = modified.sha256;
      extra.history.operations[operationIndex].arguments_bytes = Buffer.from(modified.json);
      extra.history.operations[operationIndex].arguments_sha256 = modified.sha256;
      expect(() => validate(extra)).toThrow();
    } finally {
      db.close();
    }
  });

  it('rejects a prototype-named extra opening argument without mutating the input', () => {
    const { db } = fixture();
    try {
      strictV2Write(db, () =>
        recordGenerationPricingEvidence(db, { rootId: 'root', generation: 1, evidence }),
      );
      const raw = collectStrictV2RawHistoryWithPricing(db, 'root');
      mark(raw, 0);
      const row = raw.history.journal[0];
      const envelope = strictV2Decode({
        json: (row.arguments_bytes as Buffer).toString('utf8'),
        sha256: row.arguments_sha256 as string,
      }) as { arguments: Record<string, unknown> };
      Object.defineProperty(envelope.arguments, '__proto__', {
        value: { unexpected: true },
        enumerable: true,
      });
      const encoded = strictV2Encode(envelope);
      row.arguments_bytes = Buffer.from(encoded.json);
      row.arguments_sha256 = encoded.sha256;
      const operation = raw.history.operations.find(
        (item) => item.operation_id === row.operation_id,
      );
      if (!operation) throw new Error('Missing operation');
      operation.arguments_bytes = Buffer.from(encoded.json);
      operation.arguments_sha256 = encoded.sha256;
      const before = deserialize(serialize(raw));
      expect(() => validate(raw)).toThrow();
      expect(isDeepStrictEqual(raw, before)).toBe(true);
    } finally {
      db.close();
    }
  });
});
