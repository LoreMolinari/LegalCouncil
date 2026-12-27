// ─── CLI Command Tests ──────────────────────────────────────────────────────
// Tests CLI module loading and the NDJSON shape of cost events.

import { describe, it, expect } from 'vitest';
import { costEstimate } from '../helpers/estimate.js';

// ─── Configuration CLI Tests ────────────────────────────────────────────────

describe('Configuration CLI', () => {
  it('config module loads', async () => {
    const mod = await import('../../src/cli/config.js');
    expect(mod).toBeDefined();
  });

  it('cases module loads', async () => {
    const mod = await import('../../src/cli/cases/index.js');
    expect(mod).toBeDefined();
  });
});

// ─── NDJSON Output Tests ────────────────────────────────────────────────────

describe('NDJSON Output', () => {
  it('estimates cost as structured object (NDJSON-compatible)', () => {
    const est = costEstimate({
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
            turns: [{ actor: 'attore', act: 'memoria', when: undefined }],
          },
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
        id: 'dossier-1',
        case_id: 'case-1',
        finalized: false,
        facts: 'Fatti.',
        issues: 'Issues.',
        timeline: 'Timeline.',
      },
      axes: [],
      n_runs: 1,
    });

    // Should be serializable to JSON (NDJSON format)
    const json = JSON.stringify(est);
    const parsed = JSON.parse(json);
    expect(parsed.total_cost_usd).toBeGreaterThan(0);
    expect(parsed.breakdown).toBeDefined();
    expect(parsed.recommended_cap_usd).toBeDefined();
  });

  it('cost events are NDJSON-serializable', () => {
    const events = [
      { cost_usd: 1.5, provider: 'litellm' },
      { cost_usd: 2.0, provider: 'ollama' },
    ];

    for (const event of events) {
      const line = JSON.stringify(event);
      const parsed = JSON.parse(line);
      expect(parsed.cost_usd).toBe(event.cost_usd);
      expect(parsed.provider).toBe(event.provider);
    }
  });
});
