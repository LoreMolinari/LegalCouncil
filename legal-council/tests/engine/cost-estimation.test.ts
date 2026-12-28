// ─── Cost Estimation Tests ──────────────────────────────────────────────────

import { describe, it, expect } from 'vitest';
import { estimateCost } from '../../src/engine/cost-estimation.js';
import { calculateCallCost } from '../../src/engine/providers/cost.js';
import { loadProcedureById } from '../../src/engine/procedure-loader.js';

const SAMPLE_PROCEDURE = {
  id: 'test_civil',
  version: 1,
  label_it: 'Test',
  roles: [
    { id: 'attore', kind: 'party_counsel' as const, selectable: true },
    { id: 'giudice', kind: 'judge' as const, selectable: false },
  ],
  phases: [
    {
      id: 'filing',
      ref: 'art. 165',
      medium: 'written' as const,
      turns: [
        { actor: 'attore', act: 'memoria' },
        { actor: 'giudice', act: 'decreto' },
      ],
    },
    {
      id: 'decision',
      ref: 'art. 281',
      medium: 'ruling' as const,
      turns: [{ actor: 'giudice', act: 'sentenza' }],
    },
  ],
  outcome: { raw: 'Sentenza', normalized: ['favourable', 'partial', 'unfavourable'] },
};

const DOSSIER = {
  id: 'd1',
  case_id: 'c1',
  facts: 'Fatto 1. Fatto 2. Contratto tra le parti per la vendita di beni.',
  issues: 'Responsabilità contrattuale. Inadempimento.',
  timeline: '01/01/2023 contratto. 01/06/2023 citazione.',
  finalized: true,
};

const PROFILE = {
  fidelity: 'full' as const,
  medium: 'both' as const,
  judge_role: 'referee' as const,
  evidence_contest: false,
  length: 'standard' as const,
};

describe('Cost Estimation', () => {
  it('estimates one combined civil submission round instead of three in compressed mode', () => {
    const params = {
      procedure: loadProcedureById('civil_ordinary')!,
      dossier: DOSSIER,
      axes: [],
      n_runs: 1,
    };
    const full = estimateCost({ ...params, profile: PROFILE });
    const compressed = estimateCost({ ...params, profile: { ...PROFILE, fidelity: 'compressed' } });
    for (const role of ['attore', 'convenuto']) {
      expect(compressed.breakdown.find((entry) => entry.role === role)?.turns).toBe(
        full.breakdown.find((entry) => entry.role === role)!.turns - 2,
      );
    }
    expect(compressed.breakdown.find((entry) => entry.role === 'giudice')?.turns).toBe(
      full.breakdown.find((entry) => entry.role === 'giudice')?.turns,
    );
  });

  it('returns a cost estimate', () => {
    const estimate = estimateCost({
      procedure: SAMPLE_PROCEDURE,
      profile: PROFILE,
      dossier: DOSSIER,
      axes: [],
      n_runs: 3,
    });

    expect(estimate.total_cost_usd).toBeGreaterThan(0);
    expect(estimate.cost_per_run_usd).toBeGreaterThan(0);
    expect(estimate.recommended_cap_usd).toBeGreaterThan(estimate.total_cost_usd);
    expect(estimate.total_tokens).toBeGreaterThan(0);
    expect(estimate.breakdown.length).toBeGreaterThan(0);
  });

  it('increases estimate with more runs', () => {
    const e3 = estimateCost({
      procedure: SAMPLE_PROCEDURE,
      profile: PROFILE,
      dossier: DOSSIER,
      axes: [],
      n_runs: 3,
    });
    const e6 = estimateCost({
      procedure: SAMPLE_PROCEDURE,
      profile: PROFILE,
      dossier: DOSSIER,
      axes: [],
      n_runs: 6,
    });

    expect(e6.total_cost_usd).toBeGreaterThan(e3.total_cost_usd);
    expect(e6.cost_per_run_usd).toBeCloseTo(e3.cost_per_run_usd);
  });

  it('decreases estimate for concise length', () => {
    const std = estimateCost({
      procedure: SAMPLE_PROCEDURE,
      profile: PROFILE,
      dossier: DOSSIER,
      axes: [],
      n_runs: 1,
    });
    const conc = estimateCost({
      procedure: SAMPLE_PROCEDURE,
      profile: { ...PROFILE, length: 'concise' as const },
      dossier: DOSSIER,
      axes: [],
      n_runs: 1,
    });

    expect(conc.total_cost_usd).toBeLessThan(std.total_cost_usd);
  });

  it('increases estimate for detailed length', () => {
    const std = estimateCost({
      procedure: SAMPLE_PROCEDURE,
      profile: PROFILE,
      dossier: DOSSIER,
      axes: [],
      n_runs: 1,
    });
    const det = estimateCost({
      procedure: SAMPLE_PROCEDURE,
      profile: { ...PROFILE, length: 'detailed' as const },
      dossier: DOSSIER,
      axes: [],
      n_runs: 1,
    });

    expect(det.total_cost_usd).toBeGreaterThan(std.total_cost_usd);
  });

  it('includes breakdown by role', () => {
    const estimate = estimateCost({
      procedure: SAMPLE_PROCEDURE,
      profile: PROFILE,
      dossier: DOSSIER,
      axes: [],
      n_runs: 3,
    });

    expect(estimate.breakdown).toBeDefined();
    for (const b of estimate.breakdown) {
      expect(b.role).toBeDefined();
      expect(b.tier).toBeGreaterThanOrEqual(1);
      expect(b.tier).toBeLessThanOrEqual(3);
      expect(b.turns).toBeGreaterThan(0);
      expect(b.cost_usd).toBeGreaterThan(0);
    }
  });

  it('prices every call with the selected model, like the run does', () => {
    const base = {
      procedure: SAMPLE_PROCEDURE,
      profile: PROFILE,
      dossier: DOSSIER,
      axes: [],
      n_runs: 1,
    };
    const priced = estimateCost({ ...base, modelId: 'gpt-6-astra' });
    expect(priced.priced_model).toBe('gpt-6-astra');
    // Prices are linear in tokens, so the per-call sum equals pricing the totals at once.
    const expected = calculateCallCost({
      modelId: 'gpt-6-astra',
      usage: {
        inputTokens: priced.input_tokens,
        outputTokens: priced.output_tokens,
        source: 'estimate',
      },
      pricingDate: new Date().toISOString().slice(0, 10),
    }).totalCost;
    expect(priced.total_cost_usd).toBeCloseTo(expected, 1);
    expect(priced.total_cost_usd).not.toBeCloseTo(estimateCost(base).total_cost_usd, 1);

    // A free local model costs nothing; no model falls back to rough rates.
    expect(estimateCost({ ...base, modelId: 'ollama/qwen3:8b' }).total_cost_usd).toBe(0);
    expect(estimateCost(base).priced_model).toBeNull();
  });

  it('counts the axis text every prompt carries', () => {
    const base = {
      procedure: SAMPLE_PROCEDURE,
      profile: PROFILE,
      dossier: DOSSIER,
      axes: [],
      n_runs: 1,
      modelId: 'gpt-6-astra',
    };
    const axis = {
      kind: 'judge' as const,
      derived_value: 'measured',
      label: 'Measured Judge',
      user_override: true,
      effective_value: 'measured',
      prompt_fragment: 'Il giudice valuta ogni prova con attenzione. '.repeat(40),
    };
    const without = estimateCost(base);
    const withAxis = estimateCost({ ...base, axes: [axis] });
    expect(withAxis.input_tokens).toBeGreaterThan(without.input_tokens);
  });

  it('counts every round and every party, and its breakdown adds up to the total', () => {
    const withRounds = {
      ...SAMPLE_PROCEDURE,
      phases: [
        {
          id: 'memorie',
          ref: 'art. 171-ter',
          medium: 'written' as const,
          rounds: [
            { t_minus_days: 40, content: 'a' },
            { t_minus_days: 20, content: 'b' },
            { t_minus_days: 10, content: 'c' },
          ],
          turns: [{ actor: ['attore', 'convenuto'], act: 'memoria' }],
        },
        ...SAMPLE_PROCEDURE.phases,
      ],
    };
    const estimate = estimateCost({
      procedure: withRounds,
      profile: PROFILE,
      dossier: DOSSIER,
      axes: [],
      n_runs: 2,
      modelId: 'gpt-6-astra',
    });
    const convenuto = estimate.breakdown.find((b) => b.role === 'convenuto');
    expect(convenuto?.turns).toBe(3 * 2);
    const sum = estimate.breakdown.reduce((total, b) => total + b.cost_usd, 0);
    expect(sum).toBeCloseTo(estimate.total_cost_usd, 1);
  });

  it('applies Opus and Sonnet text-only estimate multipliers to reported estimate totals', () => {
    const base = {
      procedure: SAMPLE_PROCEDURE,
      profile: PROFILE,
      dossier: DOSSIER,
      axes: [],
      n_runs: 1,
    };
    const ordinary = estimateCost({ ...base, modelId: 'gpt-6-astra' });
    const opus = estimateCost({ ...base, modelId: 'claude-opus-5-5' });
    const sonnet = estimateCost({ ...base, modelId: 'claude-sonnet-5-5' });
    expect(opus.input_tokens).toBeGreaterThan(ordinary.input_tokens);
    expect(sonnet.input_tokens).toBe(opus.input_tokens);
    expect(opus.output_tokens).toBe(ordinary.output_tokens);
    expect(sonnet.output_tokens).toBe(ordinary.output_tokens);
    expect(opus.total_tokens).toBe(opus.input_tokens + opus.output_tokens);
    expect(opus.breakdown.reduce((sum, item) => sum + item.input_tokens, 0)).toBe(
      opus.input_tokens,
    );
  });

  it('caps output tokens at the limit runs send', () => {
    const base = {
      procedure: SAMPLE_PROCEDURE,
      profile: { ...PROFILE, length: 'detailed' as const },
      dossier: DOSSIER,
      axes: [],
      n_runs: 1,
    };
    const unlimited = estimateCost(base);
    const limited = estimateCost({ ...base, maxOutputTokens: 1000 });
    const calls = limited.breakdown.reduce((n, b) => n + b.turns, 0);
    expect(limited.output_tokens).toBe(1000 * calls);
    expect(limited.output_tokens).toBeLessThan(unlimited.output_tokens);
  });
});
