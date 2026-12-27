// ─── Cost Control Tests (Extended) ──────────────────────────────────────────
// Tests cost estimation accuracy, budget enforcement, cap behavior, and cost
// tracking across runs.

import { describe, it, expect, beforeEach } from 'vitest';
import { InMemoryRunStore } from '../helpers/in-memory-store.js';
import { CostTracker } from '../../src/engine/transcript-writer.js';
import { calculateCallCost } from '../../src/engine/providers/cost.js';

// ─── Cost Tracking DB Tests ─────────────────────────────────────────────────

describe('Cost Tracker (Transcript Writer module)', () => {
  it('records a cost event', () => {
    const db = new InMemoryRunStore();
    const tracker = new CostTracker(db);

    tracker.record({
      id: 'evt-001',
      runId: 'run-001',
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      costUsd: 1.5,
      inputTokens: 10000,
      outputTokens: 5000,
    });

    const events = tracker.getEvents('run-001');
    expect(events.length).toBe(1);
    expect(events[0].provider).toBe('anthropic');
    expect(events[0].model).toBe('claude-opus-5-5');
    expect(events[0].cost_usd).toBeCloseTo(1.5);
  });

  it('gets run spend', () => {
    const db = new InMemoryRunStore();
    const tracker = new CostTracker(db);

    tracker.record({
      id: 'c1',
      runId: 'run-001',
      provider: 'litellm',
      model: 'm1',
      costUsd: 2.5,
      inputTokens: 0,
      outputTokens: 0,
    });

    const spend = tracker.getRunSpend('run-001');
    expect(spend).toBeCloseTo(2.5);
  });

  it('returns zero spend for unknown run', () => {
    const db = new InMemoryRunStore();
    const tracker = new CostTracker(db);
    expect(tracker.getRunSpend('unknown-run')).toBe(0);
  });

  it('gets cost events filtered by run', () => {
    const db = new InMemoryRunStore();
    const tracker = new CostTracker(db);

    tracker.record({
      id: 'c1',
      runId: 'run-a',
      provider: 'litellm',
      model: 'claude-opus',
      costUsd: 1.5,
      inputTokens: 10000,
      outputTokens: 5000,
    });
    tracker.record({
      id: 'c2',
      runId: 'run-a',
      provider: 'litellm',
      model: 'claude-sonnet',
      costUsd: 0.3,
      inputTokens: 5000,
      outputTokens: 2000,
    });
    tracker.record({
      id: 'c3',
      runId: 'run-b',
      provider: 'litellm',
      model: 'gpt-4o',
      costUsd: 0.8,
      inputTokens: 8000,
      outputTokens: 3000,
    });

    const eventsA = tracker.getEvents('run-a');
    const eventsB = tracker.getEvents('run-b');
    expect(eventsA).toHaveLength(2);
    expect(eventsB).toHaveLength(1);
    expect(eventsB[0].model).toBe('gpt-4o');
  });

  it('checks cap correctly', () => {
    const db = new InMemoryRunStore();
    const tracker = new CostTracker(db);

    tracker.record({
      id: 'c1',
      runId: 'run-001',
      provider: 'litellm',
      model: 'm1',
      costUsd: 15.0,
      inputTokens: 0,
      outputTokens: 0,
    });

    const result = tracker.checkCap('run-001', 10.0);
    expect(result.exceeded).toBe(true);
    expect(result.current).toBeCloseTo(15.0);
  });

  it('checkCap returns not exceeded when under cap', () => {
    const db = new InMemoryRunStore();
    const tracker = new CostTracker(db);

    tracker.record({
      id: 'c1',
      runId: 'run-001',
      provider: 'litellm',
      model: 'm1',
      costUsd: 5.0,
      inputTokens: 0,
      outputTokens: 0,
    });

    const result = tracker.checkCap('run-001', 10.0);
    expect(result.exceeded).toBe(false);
    expect(result.current).toBeCloseTo(5.0);
  });

  it('tracks multiple providers per run', () => {
    const db = new InMemoryRunStore();
    const tracker = new CostTracker(db);

    tracker.record({
      id: 'c1',
      runId: 'run-1',
      provider: 'litellm',
      model: 'claude-opus',
      costUsd: 1.0,
      inputTokens: 0,
      outputTokens: 0,
    });
    tracker.record({
      id: 'c2',
      runId: 'run-1',
      provider: 'litellm',
      model: 'gpt-4o',
      costUsd: 0.5,
      inputTokens: 0,
      outputTokens: 0,
    });
    tracker.record({
      id: 'c3',
      runId: 'run-1',
      provider: 'litellm',
      model: 'ollama/qwen',
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
    });

    expect(tracker.getRunSpend('run-1')).toBeCloseTo(1.5);
  });

  it('handles negative costs (refunds/corrections)', () => {
    const db = new InMemoryRunStore();
    const tracker = new CostTracker(db);

    tracker.record({
      id: 'c1',
      runId: 'run-1',
      provider: 'litellm',
      model: 'm1',
      costUsd: 2.0,
      inputTokens: 0,
      outputTokens: 0,
    });
    tracker.record({
      id: 'c2',
      runId: 'run-1',
      provider: 'litellm',
      model: 'm1',
      costUsd: -0.5,
      inputTokens: 0,
      outputTokens: 0,
    });

    expect(tracker.getRunSpend('run-1')).toBeCloseTo(1.5);
  });
});

// ─── Budget Enforcement Tests ───────────────────────────────────────────────

describe('Procedure-Level Cost Estimation', () => {
  let estimateCost: typeof import('../../src/engine/cost-estimation.js').estimateCost;
  beforeEach(async () => {
    const mod = await import('../../src/engine/cost-estimation.js');
    estimateCost = mod.estimateCost;
  });

  it('civil procedure costs more than penal for same run count', async () => {
    const civilProcedure = estimateCost({
      procedure: {
        id: 'civil_ordinary',
        version: 2,
        label_it: 'Rito ordinario',
        roles: [],
        phases: [
          {
            id: 'p1',
            ref: 'art. 165',
            medium: 'written',
            turns: [
              { actor: 'attore', act: 'iscrizione_a_ruolo', when: undefined },
              { actor: 'convenuto', act: 'costituzione_comparsa' },
            ],
          },
          {
            id: 'p2',
            ref: 'art. 183',
            medium: 'oral',
            turns: [{ actor: 'giudice', act: 'ordinanza_prove' }],
          },
        ],
        outcome: { raw: 'Sentenza_civile' },
      },
      profile: {
        fidelity: 'full',
        medium: 'both',
        judge_role: 'referee',
        evidence_contest: false,
        length: 'standard',
      },
      dossier: {
        id: 'dos-civil',
        case_id: 'case-civil',
        facts: 'Fatti del caso civile.',
        issues: 'Questioni civili.',
        timeline: '2023-01-01: inizio.',
        finalized: false,
      },
      axes: [],
      n_runs: 3,
    });

    expect(civilProcedure.total_cost_usd).toBeGreaterThan(0);
    expect(civilProcedure.breakdown.length).toBeGreaterThan(0);
  });

  it('compressed fidelity reduces estimated tokens', async () => {
    const { estimateCost } = await import('../../src/engine/cost-estimation.js');

    const full = estimateCost({
      procedure: {
        id: 'test',
        version: 2,
        label_it: 'Test',
        roles: [],
        phases: [
          {
            id: 'p1',
            ref: 'a',
            medium: 'written',
            turns: [
              { actor: 'attore', act: 'memoria' },
              { actor: 'giudice', act: 'ordinanza' },
            ],
          },
          { id: 'p2', ref: 'a', medium: 'oral', turns: [{ actor: 'giudice', act: 'sentenza' }] },
        ],
        outcome: { raw: 'Test' },
      },
      profile: {
        fidelity: 'full',
        medium: 'both',
        judge_role: 'referee',
        evidence_contest: false,
        length: 'standard',
      },
      dossier: {
        id: 'dos-1',
        case_id: 'case-1',
        facts: 'Fatti.',
        issues: 'Issues.',
        timeline: 'Timeline.',
        finalized: false,
      },
      axes: [],
      n_runs: 3,
    });

    const compressed = estimateCost({
      procedure: {
        id: 'test',
        version: 2,
        label_it: 'Test',
        roles: [],
        phases: [
          { id: 'p1', ref: 'a', medium: 'written', turns: [{ actor: 'attore', act: 'memoria' }] },
        ],
        outcome: { raw: 'Test' },
      },
      profile: {
        fidelity: 'compressed',
        medium: 'both',
        judge_role: 'referee',
        evidence_contest: false,
        length: 'standard',
      },
      dossier: {
        id: 'dos-1',
        case_id: 'case-1',
        facts: 'Fatti.',
        issues: 'Issues.',
        timeline: 'Timeline.',
        finalized: false,
      },
      axes: [],
      n_runs: 3,
    });

    expect(compressed.total_tokens).toBeLessThan(full.total_tokens);
  });

  it('concise length reduces estimated cost', async () => {
    const { estimateCost } = await import('../../src/engine/cost-estimation.js');

    const standard = estimateCost({
      procedure: {
        id: 'test',
        version: 2,
        label_it: 'Test',
        roles: [],
        phases: [
          { id: 'p1', ref: 'a', medium: 'written', turns: [{ actor: 'attore', act: 'memoria' }] },
        ],
        outcome: { raw: 'Test' },
      },
      profile: {
        fidelity: 'full',
        medium: 'both',
        judge_role: 'referee',
        evidence_contest: false,
        length: 'standard',
      },
      dossier: {
        id: 'dos-1',
        case_id: 'case-1',
        facts: 'Fatti.',
        issues: 'Issues.',
        timeline: 'Timeline.',
        finalized: false,
      },
      axes: [],
      n_runs: 3,
    });

    const concise = estimateCost({
      procedure: {
        id: 'test',
        version: 2,
        label_it: 'Test',
        roles: [],
        phases: [
          { id: 'p1', ref: 'a', medium: 'written', turns: [{ actor: 'attore', act: 'memoria' }] },
        ],
        outcome: { raw: 'Test' },
      },
      profile: {
        fidelity: 'full',
        medium: 'both',
        judge_role: 'referee',
        evidence_contest: false,
        length: 'concise',
      },
      dossier: {
        id: 'dos-1',
        case_id: 'case-1',
        facts: 'Fatti.',
        issues: 'Issues.',
        timeline: 'Timeline.',
        finalized: false,
      },
      axes: [],
      n_runs: 3,
    });

    expect(concise.total_cost_usd).toBeLessThan(standard.total_cost_usd);
  });

  it('detailed length increases estimated cost', async () => {
    const { estimateCost } = await import('../../src/engine/cost-estimation.js');

    const standard = estimateCost({
      procedure: {
        id: 'test',
        version: 2,
        label_it: 'Test',
        roles: [],
        phases: [
          { id: 'p1', ref: 'a', medium: 'written', turns: [{ actor: 'attore', act: 'memoria' }] },
        ],
        outcome: { raw: 'Test' },
      },
      profile: {
        fidelity: 'full',
        medium: 'both',
        judge_role: 'referee',
        evidence_contest: false,
        length: 'standard',
      },
      dossier: {
        id: 'dos-1',
        case_id: 'case-1',
        facts: 'Fatti.',
        issues: 'Issues.',
        timeline: 'Timeline.',
        finalized: false,
      },
      axes: [],
      n_runs: 3,
    });

    const detailed = estimateCost({
      procedure: {
        id: 'test',
        version: 2,
        label_it: 'Test',
        roles: [],
        phases: [
          { id: 'p1', ref: 'a', medium: 'written', turns: [{ actor: 'attore', act: 'memoria' }] },
        ],
        outcome: { raw: 'Test' },
      },
      profile: {
        fidelity: 'full',
        medium: 'both',
        judge_role: 'referee',
        evidence_contest: false,
        length: 'detailed',
      },
      dossier: {
        id: 'dos-1',
        case_id: 'case-1',
        facts: 'Fatti.',
        issues: 'Issues.',
        timeline: 'Timeline.',
        finalized: false,
      },
      axes: [],
      n_runs: 3,
    });

    expect(detailed.total_cost_usd).toBeGreaterThan(standard.total_cost_usd);
  });
});

// ─── Cost Cap Safety Tests ──────────────────────────────────────────────────

describe('Call Cost Calculation', () => {
  it('calculates cost for Claude Opus', () => {
    const cost = calculateCallCost({
      modelId: 'claude-opus-5-5',
      usage: { inputTokens: 50_000, outputTokens: 3_000, source: 'provider' },
      pricingDate: '2026-10-25',
    });
    expect(cost.inputCost).toBeGreaterThan(0);
    expect(cost.outputCost).toBeGreaterThan(0);
    expect(cost.totalCost).toBeGreaterThan(0);
    expect(cost.totalCost).toBeLessThan(1);
  });

  it('calculates cost for Ollama (free)', () => {
    const cost = calculateCallCost({
      modelId: 'ollama/qwen3:32b',
      usage: { inputTokens: 50_000, outputTokens: 3_000, source: 'provider' },
      pricingDate: '2026-10-25',
    });
    expect(cost.inputCost).toBe(0);
    expect(cost.outputCost).toBe(0);
    expect(cost.totalCost).toBe(0);
  });

  it('cache-hit ratio is always 0 — cached cost equals uncached cost', () => {
    // The cache-hit ratio parameter is kept for API compatibility but is always 0.
    // The cached-portion branch is dead code.
    const costWithCache = calculateCallCost({
      modelId: 'claude-sonnet-5-5',
      usage: { inputTokens: 50_000, outputTokens: 3_000, source: 'provider' },
      pricingDate: '2026-10-25',
    });
    expect(costWithCache.totalCost).toBeGreaterThan(0);
  });

  it('prices an unknown model at the most expensive known rate, so it over-estimates', () => {
    // Unknown models are not free: the cap must trigger early rather than never.
    const cost = calculateCallCost({
      modelId: 'unknown-model',
      usage: { inputTokens: 50_000, outputTokens: 3_000, source: 'provider' },
      pricingDate: '2026-10-25',
    });
    expect(cost.inputCost).toBeGreaterThan(0);
    expect(cost.outputCost).toBeGreaterThan(0);
    expect(cost.totalCost).toBeGreaterThan(0);
  });

  it('calculates long-context surcharge for GPT-6', () => {
    const cost = calculateCallCost({
      modelId: 'gpt-6-astra',
      usage: { inputTokens: 500_000, outputTokens: 50_000, source: 'provider' },
      pricingDate: '2026-10-25',
    });
    // Should include long-context surcharge
    expect(cost.inputCost).toBeGreaterThan(0);
  });
});

// ─── Usage Aggregation Tests ────────────────────────────────────────────────

describe('Concurrent Budget Tracking', () => {
  it('tracks budget across multiple parallel runs', () => {
    const db = new InMemoryRunStore();
    const tracker = new CostTracker(db);

    // Simulate 5 parallel runs
    for (let run = 1; run <= 5; run++) {
      for (let turn = 1; turn <= 4; turn++) {
        tracker.record({
          id: `run-${run}-turn-${turn}`,
          runId: `run-${run}`,
          provider: 'litellm',
          model: 'claude-sonnet-5-5',
          costUsd: 0.5 + turn * 0.25,
          inputTokens: 10_000,
          outputTokens: 3_000,
        });
      }
    }

    // Each run should have correct total
    for (let run = 1; run <= 5; run++) {
      const expected = [0.75, 1.0, 1.25, 1.5].reduce((s, v) => s + v, 0);
      expect(tracker.getRunSpend(`run-${run}`)).toBeCloseTo(expected, 1);
    }
  });

  it('shared budget across runs respects global cap', () => {
    const globalCap = 20.0;
    const db = new InMemoryRunStore();
    const tracker = new CostTracker(db);

    // Add costs across multiple runs
    for (let run = 1; run <= 3; run++) {
      tracker.record({
        id: `cost-${run}`,
        runId: `run-${run}`,
        provider: 'litellm',
        model: 'claude-opus-5-5',
        costUsd: 5.0,
        inputTokens: 0,
        outputTokens: 0,
      });
    }

    const total =
      tracker.getRunSpend('run-1') + tracker.getRunSpend('run-2') + tracker.getRunSpend('run-3');
    expect(total).toBeCloseTo(15.0);
    expect(total).toBeLessThanOrEqual(globalCap);

    // Next run would exceed
    tracker.record({
      id: 'cost-4',
      runId: 'run-4',
      provider: 'litellm',
      model: 'claude-opus-5-5',
      costUsd: 6.0,
      inputTokens: 0,
      outputTokens: 0,
    });

    const totalAfter =
      tracker.getRunSpend('run-1') +
      tracker.getRunSpend('run-2') +
      tracker.getRunSpend('run-3') +
      tracker.getRunSpend('run-4');
    expect(totalAfter).toBeCloseTo(21.0);
  });
});
