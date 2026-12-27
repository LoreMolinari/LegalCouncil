import { describe, expect, it } from 'vitest';
import { capabilityTable } from '../../src/engine/providers/models.js';
import {
  boundStrictV2Pricing,
  freezeStrictV2Pricing,
  verifyStrictV2Pricing,
} from '../../src/engine/strict-v2-pricing.js';

const request = {
  provider: 'openai',
  model: 'gpt-6-astra',
  validFrom: '2026-11-15',
  validThrough: '2026-12-01',
  maxInputTokens: 300_000,
  maxOutputTokens: 10_000,
  cacheMode: 'included-in-input-no-storage' as const,
};

describe('strict pricing cache evidence', () => {
  it('rejects malformed cache write prices without throwing, including future schedules', () => {
    const entry = capabilityTable.get(request.model)!;
    const original = entry.pricing;
    const frozen = freezeStrictV2Pricing(request);
    if (!frozen.ok) throw new Error(frozen.reason);

    try {
      for (const cacheWritePerMTok of [null, [], '1', 1, { '5m': null }, { '5m': -1 }]) {
        for (const future of [false, true]) {
          const band = { inputPerMTok: 1, outputPerMTok: 2, cacheWritePerMTok };
          entry.pricing = {
            schedules: future
              ? [
                  { contextBands: [{ inputPerMTok: 1, outputPerMTok: 2 }] },
                  { effectiveOn: '2027-01-01', contextBands: [band] },
                ]
              : [{ contextBands: [band] }],
          } as unknown as typeof entry.pricing;
          expect(freezeStrictV2Pricing(request).ok).toBe(false);
          expect(verifyStrictV2Pricing(frozen.value)).toBe(false);
          expect(boundStrictV2Pricing(frozen.value, request.validFrom).ok).toBe(false);
        }
      }
    } finally {
      entry.pricing = original;
    }
  });
});
