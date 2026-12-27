/**
 * The ./engine entry point is a compatibility surface. These checks pin the live
 * price-table and error exports that callers of the package rely on.
 */

import { describe, it, expect } from 'vitest';
import * as engine from '../../src/engine/index.js';
import { capabilityTable } from '../../src/engine/providers/models.js';
import { calculateCallCost } from '../../src/engine/providers/cost.js';
import { ChatCompletionError } from '../../src/engine/chat-completion.js';

describe('engine entry point', () => {
  it('exports the price table and the per-call cost function', () => {
    expect(engine.capabilityTable).toBe(capabilityTable);
    expect(engine.calculateCallCost).toBe(calculateCallCost);
    expect(
      engine.calculateCallCost({
        modelId: 'gpt-6-astra',
        usage: { inputTokens: 1_000_000, outputTokens: 0, source: 'provider' },
        pricingDate: '2026-10-25',
      }).totalCost,
    ).toBeGreaterThan(0);
  });

  it('exports the chat-completion error class', () => {
    expect(engine.ChatCompletionError).toBe(ChatCompletionError);
  });
});
