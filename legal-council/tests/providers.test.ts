// ============================================================================
// Legal Council — Provider Layer Tests: model catalogue
// ============================================================================

import { describe, it, expect } from 'vitest';
import { capabilityTable, findModelEntry } from '../src/engine/providers/models.js';

// ─── Model Registry Tests ────────────────────────────────────────────────────

describe('Model Registry', () => {
  it('has models for all providers', () => {
    const providers = new Set();
    for (const m of capabilityTable.values()) {
      providers.add(m.provider);
    }
    expect(providers.has('anthropic')).toBe(true);
    expect(providers.has('openai')).toBe(true);
    expect(providers.has('gemini')).toBe(true);
    expect(providers.has('mistral')).toBe(true);
    expect(providers.has('ollama')).toBe(true);
  });

  it('requires a fresh first-party source for every model price', () => {
    const allowedHosts: Record<string, string[]> = {
      anthropic: ['platform.claude.com'],
      openai: ['developers.openai.com'],
      gemini: ['ai.google.dev'],
      mistral: ['docs.mistral.ai'],
      ollama: ['ollama.com', 'docs.ollama.com'],
    };
    // The price-freshness window is a 90-day age check against today's date. It
    // is gated behind LC_PRICE_FRESHNESS so the normal suite never depends on
    // the wall clock (a stale verifiedOn would otherwise red every unrelated
    // PR). The scheduled CI job (see .github/workflows/legal-council.yml) runs
    // this test with LC_PRICE_FRESHNESS=1 so the age check still enforces
    // freshness on a nightly/weekly cadence.
    const checkFreshness = process.env.LC_PRICE_FRESHNESS === '1';
    const today = new Date();
    const freshestAllowed = new Date(today.getTime() - 90 * 24 * 60 * 60 * 1000);

    for (const entry of capabilityTable.values()) {
      const { sourceUrls, verifiedOn } = entry.pricingProvenance;
      if (entry.provider === 'mock') {
        expect(entry.pricing.schedules[0].contextBands[0]).toMatchObject({
          inputPerMTok: 0,
          outputPerMTok: 0,
        });
        continue;
      }
      expect(sourceUrls.length, entry.id).toBeGreaterThan(0);
      expect(new Set(sourceUrls).size, entry.id).toBe(sourceUrls.length);
      const expectedSources = entry.provider === 'anthropic' ? 3 : 2;
      expect(sourceUrls.length, entry.id).toBeGreaterThanOrEqual(expectedSources);
      for (const source of sourceUrls) {
        const url = new URL(source);
        expect(url.protocol, entry.id).toBe('https:');
        expect(allowedHosts[entry.provider], entry.id).toContain(url.hostname);
      }

      // Date-freshness assertions run only when explicitly requested.
      if (checkFreshness) {
        const checkedAt = new Date(`${verifiedOn}T00:00:00.000Z`);
        expect(checkedAt.toISOString().slice(0, 10), entry.id).toBe(verifiedOn);
        expect(checkedAt.getTime(), entry.id).toBeLessThanOrEqual(today.getTime());
        expect(checkedAt.getTime(), entry.id).toBeGreaterThanOrEqual(freshestAllowed.getTime());
      }
    }
  });

  it('keeps audited model rates and announced changes explicit', () => {
    expect(findModelEntry('claude-opus-5-5')?.pricing.schedules[0]?.contextBands[0]).toMatchObject({
      inputPerMTok: 4,
      outputPerMTok: 20,
      cacheReadPerMTok: 0.2,
      cacheWritePerMTok: { '5m': 5, '1h': 8 },
    });
    expect(
      findModelEntry('claude-sonnet-5-5')?.pricing.schedules[0]?.contextBands[0],
    ).toMatchObject({
      inputPerMTok: 2,
      outputPerMTok: 10,
      cacheReadPerMTok: 0.1,
      cacheWritePerMTok: { '5m': 2.5, '1h': 4 },
    });
    expect(
      findModelEntry('claude-haiku-4-5-20251001')?.pricing.schedules[0]?.contextBands[0],
    ).toMatchObject({
      inputPerMTok: 1,
      outputPerMTok: 5,
      cacheReadPerMTok: 0.1,
      cacheWritePerMTok: { '5m': 1.25, '1h': 2 },
    });
    expect(findModelEntry('gpt-6-astra')?.pricing.schedules[0]?.contextBands).toHaveLength(2);
    expect(findModelEntry('gpt-6.1-sol')?.pricing.schedules[0]?.contextBands[1]).toMatchObject({
      inputPerMTok: 4,
      outputPerMTok: 15,
    });
    expect(findModelEntry('gemini-3.1-pro-preview')?.pricing.schedules[0]?.contextBands).toEqual([
      { maxInputTokens: 200_000, inputPerMTok: 2, outputPerMTok: 12, cacheReadPerMTok: 0.2 },
      { inputPerMTok: 4, outputPerMTok: 18, cacheReadPerMTok: 0.4 },
    ]);
    expect(findModelEntry('gemini-3.8-flash')?.pricing.schedules[0]?.contextBands[0]).toMatchObject(
      { inputPerMTok: 0.75, outputPerMTok: 3.75, cacheReadPerMTok: 0.075 },
    );
    expect(findModelEntry('gemini-3.8-flash')?.pricing.schedules[1]?.contextBands[0]).toMatchObject(
      { inputPerMTok: 1.5, outputPerMTok: 7.5, cacheReadPerMTok: 0.15 },
    );
    expect(findModelEntry('gemini-3.8-flash')?.pricing.schedules[1]?.effectiveOn).toBe(
      '2027-01-01',
    );
    expect(
      findModelEntry('mistral-large-3-25-12')?.pricing.schedules[0]?.contextBands[0],
    ).toMatchObject({ inputPerMTok: 0.5, outputPerMTok: 1.5 });
    expect(
      findModelEntry('mistral-small-4-0-26-03')?.pricing.schedules[0]?.contextBands[0],
    ).toMatchObject({ inputPerMTok: 0.15, outputPerMTok: 0.6 });
    expect(findModelEntry('gpt-6-luna')?.pricing.schedules[0]?.contextBands).toEqual([
      {
        maxInputTokens: 272_000,
        inputPerMTok: 0.1,
        outputPerMTok: 0.5,
        cacheReadPerMTok: 0.01,
        cacheWritePerMTok: { '30m': 0.125, '12h': 0.25 },
      },
      {
        inputPerMTok: 0.2,
        outputPerMTok: 0.75,
        cacheReadPerMTok: 0.02,
        cacheWritePerMTok: { '30m': 0.25, '12h': 0.5 },
      },
    ]);
  });

  it('prices the Ollama local models at zero', () => {
    const ollama = [...capabilityTable.values()].filter((m) => m.provider === 'ollama');
    expect(ollama.length).toBeGreaterThan(0);
    for (const m of ollama) {
      expect(m.pricing.schedules[0]?.contextBands[0]?.inputPerMTok).toBe(0);
      expect(m.pricing.schedules[0]?.contextBands[0]?.outputPerMTok).toBe(0);
    }
  });

  it('can look up models by ID', () => {
    const opus = capabilityTable.get('claude-opus-5-5');
    expect(opus).toBeDefined();
    expect(opus?.tier).toBe(1);
  });

  it('returns undefined for unknown models', () => {
    expect(capabilityTable.get('nonexistent-model')).toBeUndefined();
  });

  it('looks a model up by id, dropping a route prefix when the exact id is absent', () => {
    expect(findModelEntry('claude-opus-5-5')?.tier).toBe(1);
    // Gateways name models "<provider>/<model>"; the table keeps the bare id.
    expect(findModelEntry('anthropic/claude-opus-5-5')?.tier).toBe(1);
    expect(findModelEntry('litellm/nonexistent-model')).toBeUndefined();
    // A table id that contains a slash matches on the full id first.
    expect(findModelEntry('ollama/qwen3:8b')?.provider).toBe('ollama');
    expect(findModelEntry('openai/nonexistent-model')).toBeUndefined();
  });

  it('counts models per provider', () => {
    const anthropicCount = [...capabilityTable.values()].filter(
      (m) => m.provider === 'anthropic',
    ).length;
    expect(anthropicCount).toBeGreaterThan(0);

    const ollamaCount = [...capabilityTable.values()].filter((m) => m.provider === 'ollama').length;
    expect(ollamaCount).toBe(3);
  });

  it('tier counts are accurate', () => {
    const tierCounts = { 1: 0, 2: 0, 3: 0 };
    for (const m of capabilityTable.values()) {
      tierCounts[m.tier as 1 | 2 | 3]++;
    }
    expect(tierCounts[1]).toBeGreaterThan(0);
    expect(tierCounts[2]).toBeGreaterThan(0);
    expect(tierCounts[3]).toBeGreaterThan(0);
  });

  // ── Fix #3: No duplicate model IDs ─────────────────────────────────────────

  it('all model ids in capabilityTable are unique', () => {
    const ids = [...capabilityTable.keys()];
    const duplicates = ids.filter((id, i) => ids.indexOf(id) !== i);
    expect(duplicates).toHaveLength(0);
  });

  it('dedupe keeps tier-1 entries when duplicates exist at import time', () => {
    // gpt-6.1-sol exists in tier-1 (tier-1 entry kept by dedupe).
    const gpt = findModelEntry('gpt-6.1-sol');
    expect(gpt).toBeDefined();
    expect(gpt!.tier).toBe(1);

    // claude-haiku-4-5-20251001 is tier-2 in the catalogue.
    const haiku = findModelEntry('claude-haiku-4-5-20251001');
    expect(haiku).toBeDefined();
    expect(haiku!.tier).toBe(2);
  });
});
