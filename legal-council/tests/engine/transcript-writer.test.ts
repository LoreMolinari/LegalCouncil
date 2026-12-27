// ─── Transcript Writer & Cost Tracker Tests ──────────────────────────────────

import { describe, it, expect } from 'vitest';
import { InMemoryRunStore } from '../helpers/in-memory-store.js';
import { TranscriptWriter, CostTracker } from '../../src/engine/transcript-writer.js';

describe('TranscriptWriter', () => {
  it('appends entries with auto-incremented sequence numbers', () => {
    const db = new InMemoryRunStore();
    const writer = new TranscriptWriter(db);

    writer.append({
      id: 'txn-1',
      run_id: 'run-1',
      actor: 'attore',
      actType: 'written',
      content: 'Citazione...',
      isAiGenerated: true,
      phaseId: 'filing',
      turnAct: 'citazione',
    });

    const entries = writer.getTranscript('run-1');
    expect(entries).toHaveLength(1);
    expect(entries[0].sequence_number).toBe(1);
    expect(entries[0].actor).toBe('attore');
  });

  it('increments sequence numbers sequentially', () => {
    const db = new InMemoryRunStore();
    const writer = new TranscriptWriter(db);

    for (let i = 1; i <= 3; i++) {
      writer.append({
        id: `txn-${i}`,
        run_id: 'run-1',
        actor: 'attore',
        actType: 'written',
        content: `Act ${i}`,
        isAiGenerated: true,
        phaseId: 'phase',
        turnAct: `act-${i}`,
      });
    }

    const entries = writer.getTranscript('run-1');
    expect(entries.map((e) => e.sequence_number)).toEqual([1, 2, 3]);
  });

  it('returns entries ordered by sequence number', () => {
    const db = new InMemoryRunStore();
    const writer = new TranscriptWriter(db);

    writer.append({
      id: 'a',
      run_id: 'run-1',
      actor: 'a',
      actType: 'written',
      content: '1',
      isAiGenerated: false,
      phaseId: 'p',
      turnAct: 't',
    });
    writer.append({
      id: 'b',
      run_id: 'run-1',
      actor: 'b',
      actType: 'oral',
      content: '2',
      isAiGenerated: true,
      phaseId: 'p',
      turnAct: 't',
    });
    writer.append({
      id: 'c',
      run_id: 'run-1',
      actor: 'c',
      actType: 'ruling',
      content: '3',
      isAiGenerated: true,
      phaseId: 'p',
      turnAct: 't',
    });

    const entries = writer.getTranscript('run-1');
    expect(entries[0].content).toBe('1');
    expect(entries[1].content).toBe('2');
    expect(entries[2].content).toBe('3');
  });

  it('filters by phase', () => {
    const db = new InMemoryRunStore();
    const writer = new TranscriptWriter(db);

    writer.append({
      id: 'a',
      run_id: 'run-1',
      actor: 'a',
      actType: 'written',
      content: 'p1',
      isAiGenerated: true,
      phaseId: 'phase-1',
      turnAct: 't1',
    });
    writer.append({
      id: 'b',
      run_id: 'run-1',
      actor: 'b',
      actType: 'written',
      content: 'p2',
      isAiGenerated: true,
      phaseId: 'phase-2',
      turnAct: 't2',
    });

    const p1Entries = writer.getTranscript('run-1').filter((e) => e.phase_id === 'phase-1');
    expect(p1Entries).toHaveLength(1);
    expect(p1Entries[0].content).toBe('p1');
  });

  it('generates unique IDs for different runs', () => {
    const db = new InMemoryRunStore();
    const writer = new TranscriptWriter(db);

    writer.append({
      id: 'a',
      run_id: 'run-a',
      actor: 'a',
      actType: 'written',
      content: 'x',
      isAiGenerated: true,
      phaseId: 'p',
      turnAct: 't',
    });
    writer.append({
      id: 'b',
      run_id: 'run-b',
      actor: 'a',
      actType: 'written',
      content: 'y',
      isAiGenerated: true,
      phaseId: 'p',
      turnAct: 't',
    });

    expect(writer.getTranscript('run-a').length).toBe(1);
    expect(writer.getTranscript('run-b').length).toBe(1);
  });

  it('counts entries correctly', () => {
    const db = new InMemoryRunStore();
    const writer = new TranscriptWriter(db);

    expect(writer.getTranscript('run-1').length).toBe(0);

    writer.append({
      id: 'a',
      run_id: 'run-1',
      actor: 'a',
      actType: 'written',
      content: 'x',
      isAiGenerated: true,
      phaseId: 'p',
      turnAct: 't',
    });
    writer.append({
      id: 'b',
      run_id: 'run-1',
      actor: 'b',
      actType: 'written',
      content: 'y',
      isAiGenerated: true,
      phaseId: 'p',
      turnAct: 't',
    });

    expect(writer.getTranscript('run-1').length).toBe(2);
  });
});

describe('CostTracker', () => {
  it('records cost events', () => {
    const db = new InMemoryRunStore();
    const tracker = new CostTracker(db);

    tracker.record({
      id: 'cost-1',
      runId: 'run-1',
      provider: 'litellm',
      model: 'anthropic/claude-3.5-sonnet',
      costUsd: 0.05,
      inputTokens: 5000,
      outputTokens: 2000,
    });

    expect(tracker.getRunSpend('run-1')).toBeCloseTo(0.05);
  });

  it('accumulates costs across multiple events', () => {
    const db = new InMemoryRunStore();
    const tracker = new CostTracker(db);

    tracker.record({
      id: 'c1',
      runId: 'run-1',
      provider: 'litellm',
      model: 'm1',
      costUsd: 0.1,
      inputTokens: 1000,
      outputTokens: 500,
    });
    tracker.record({
      id: 'c2',
      runId: 'run-1',
      provider: 'litellm',
      model: 'm2',
      costUsd: 0.2,
      inputTokens: 2000,
      outputTokens: 1000,
    });

    expect(tracker.getRunSpend('run-1')).toBeCloseTo(0.3);
  });

  it('returns zero spend for unknown runs', () => {
    const db = new InMemoryRunStore();
    const tracker = new CostTracker(db);
    expect(tracker.getRunSpend('nonexistent')).toBe(0);
  });

  it('checks cost cap correctly', () => {
    const db = new InMemoryRunStore();
    const tracker = new CostTracker(db);

    tracker.record({
      id: 'c1',
      runId: 'run-1',
      provider: 'litellm',
      model: 'm1',
      costUsd: 0.5,
      inputTokens: 0,
      outputTokens: 0,
    });

    const check1 = tracker.checkCap('run-1', 1.0);
    expect(check1.exceeded).toBe(false);
    expect(check1.current).toBeCloseTo(0.5);

    const check2 = tracker.checkCap('run-1', 0.4);
    expect(check2.exceeded).toBe(true);
  });
});
