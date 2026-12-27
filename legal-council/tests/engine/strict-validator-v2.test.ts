import { describe, expect, it } from 'vitest';
import type { RunSnapshot, ChildCheckpoint } from '../../src/types/run-store.js';
import type {
  StrictV2Bytes,
  StrictV2Event,
  StrictV2History,
  StrictV2JournalEntry,
  StrictV2ReplayState,
  StrictV2Snapshot,
} from '../../src/types/strict-v2-history.js';
import { strictV2Encode, strictV2Decode } from '../../src/types/strict-v2-canonical.js';
import { canonicalJson, canonicalJsonSha256 } from '../../src/db/strict-integrity-json.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import { replayStrictV2Event } from '../../src/engine/strict-validator-v2-replay.js';
import {
  advanceTurn,
  completeTurn,
  createMachineState,
  turnKey,
} from '../../src/engine/state-machine.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { strictSentenza } from '../../src/engine/strict-worker-sentenza.js';
import { capabilityTable } from '../../src/engine/providers/models.js';
import {
  estimateStrictV2Pricing,
  freezeStrictV2Pricing,
  freezeStrictV2ProxyPricing,
} from '../../src/engine/strict-v2-pricing.js';
import { historicalStrictV2ProxyRates } from '../../src/engine/strict-v2-proxy-pricing-history.js';

const binding = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};
function fixture(
  visible: boolean,
  inputTokens = 1,
  withTerminal = false,
  mock = false,
): StrictV2History {
  const profile = {
    fidelity: 'full' as const,
    medium: 'written' as const,
    judge_role: 'active' as const,
    evidence_contest: false,
    length: 'standard' as const,
  };
  const root = {
    id: 'root',
    case_id: 'case',
    procedure_id: 'p',
    procedure_version: 1,
    n_runs: withTerminal ? 2 : 1,
    profile,
    axes: [],
    name: '',
    cost_estimate_usd: 1,
    cost_cap_usd: 2,
    status: 'running' as const,
    started_at: 'now',
    completed_at: null,
    total_spend_usd: 0,
  };
  const pricing = {
    version: 'token-v1' as const,
    inputUsdPerMillion: mock ? 0 : 1,
    outputUsdPerMillion: mock ? 0 : 1,
  };
  const run: RunSnapshot = {
    version: 1,
    engineRevision: 'strict-worker-v1',
    root,
    children: [{ ...root, id: 'child' }, ...(withTerminal ? [{ ...root, id: 'other' }] : [])],
    procedure: {
      id: 'p',
      version: 1,
      label_it: 'test',
      roles: [{ id: 'a', kind: 'judge', selectable: false }],
      phases: [
        {
          id: 'phase',
          medium: 'written',
          visible_in_transcript: visible,
          turns: [{ actor: 'a', act: 'plea', when: 'true' }],
        },
      ],
      outcome: { raw: 'ruling' },
    },
    dossier: { id: 'd', case_id: 'case', facts: '', issues: '', timeline: '', finalized: true },
    provider: {
      provider: mock ? 'mock' : 'openai',
      baseUrl: mock ? '' : 'https://example.test/v1',
      model: mock ? 'mock' : 'm',
      maxTokens: 100,
      maxTokensField: 'max_tokens',
      temperature: null,
      stream: false,
      streamUsage: false,
      timeoutMs: 1000,
      extraBody: {},
      credentialScope: mock ? '' : 'account:1',
    },
    pricing,
  };
  const snapshot: StrictV2Snapshot = {
    protocol: 2,
    origin: 'strict-initial-launch',
    engineRevision: 'strict-worker-v1',
    pricing,
    run,
  };
  const snapshotBytes = strictV2Encode(snapshot),
    journal: StrictV2Bytes[] = [],
    receipts: StrictV2History['operationReceipts'] = [];
  const add = (event: StrictV2Event): void => {
    const entry: StrictV2JournalEntry = {
      version: 2,
      rootId: 'root',
      revision: journal.length + 1,
      generation: 1,
      operationId: `op-${journal.length + 1}`,
      previousSha256: journal.at(-1)?.sha256 ?? null,
      event,
    };
    const bytes = strictV2Encode(entry);
    journal.push(bytes);
    receipts.push({ operationId: entry.operationId, journalSha256: bytes.sha256 });
  };
  const machine = createMachineState(run.procedure, profile, []);
  machine.status = 'running';
  const cp: ChildCheckpoint = {
    version: 1,
    childId: 'child',
    revision: 1,
    machine: save(machine, 0),
    openTurn: null,
    terminal: null,
  };
  add({
    type: 'launch',
    snapshotSha256: snapshotBytes.sha256,
    ownerPid: 99,
    processIdentity: 'boot:99',
  });
  const next = advanceTurn(machine)!;
  cp.openTurn = openStrictTurn(next, () => 1);
  cp.machine = save(machine, 1);
  cp.revision++;
  add({
    type: 'open',
    childId: 'child',
    preRevision: 1,
    checkpointSha256: strictV2Encode(cp).sha256,
  });
  cp.openTurn.actors[0].progress = { state: 'dispatched', callId: 'call' };
  cp.revision++;
  add({
    type: 'dispatch',
    childId: 'child',
    preRevision: 2,
    actorIndex: 0,
    callId: 'call',
    checkpointSha256: strictV2Encode(cp).sha256,
  });
  const result = { content: 'answer', actType: 'written' as const, isAiGenerated: true };
  cp.openTurn.actors[0].progress = {
    state: 'succeeded',
    callId: 'call',
    result,
    costComplete: true,
  };
  cp.revision++;
  const cost = {
    id: 'call',
    runId: 'child',
    timestamp: 'now',
    provider: run.provider.provider,
    model: run.provider.model,
    inputTokens,
    outputTokens: 0,
    costUsd: (inputTokens * pricing.inputUsdPerMillion) / 1_000_000,
  };
  const transcript = visible
    ? {
        id: 'strict:call',
        run_id: 'child',
        sequence_number: 1,
        actor: 'a',
        act_type: 'written' as const,
        content: 'answer',
        is_ai_generated: true,
        phase_id: 'phase',
        turn_act: 'plea',
        timestamp: 'now',
      }
    : null;
  add({
    type: 'success',
    childId: 'child',
    preRevision: 3,
    actorIndex: 0,
    callId: 'call',
    result,
    cost,
    transcript,
    checkpointSha256: strictV2Encode(cp).sha256,
  });
  if (visible)
    completeTurn(
      machine,
      next.phase.id,
      turnKey(next.turn.act, next.roundIndex ?? undefined),
      'answer',
    );
  cp.machine = save(machine, 1);
  cp.openTurn = null;
  cp.revision++;
  add({
    type: 'retire',
    childId: 'child',
    preRevision: 4,
    checkpointSha256: strictV2Encode(cp).sha256,
  });
  const children = [
    { childId: 'child', parentId: 'root', terminal: false, checkpoint: strictV2Encode(cp) },
  ];
  const outcomes: StrictV2History['outcomes'] = [];
  if (withTerminal) {
    const other = createMachineState(run.procedure, profile, []);
    other.status = 'stopped';
    const sentenza = strictSentenza(other, 'other');
    const terminal: ChildCheckpoint = {
      version: 1,
      childId: 'other',
      revision: 2,
      machine: save(other, 0),
      openTurn: null,
      terminal: { status: 'stopped', sentenza },
    };
    add({
      type: 'finish',
      childId: 'other',
      preRevision: 1,
      status: 'stopped',
      checkpointSha256: strictV2Encode(terminal).sha256,
    });
    children.push({
      childId: 'other',
      parentId: 'root',
      terminal: true,
      checkpoint: strictV2Encode(terminal),
    });
    outcomes.push(sentenza);
  }
  add({ type: 'drain', ownerPid: 99, processIdentity: 'boot:99', state: 'drained' });
  add({ type: 'error' });
  return {
    snapshot: snapshotBytes,
    journal,
    operationReceipts: receipts,
    root: {
      id: 'root',
      status: 'errored',
      revision: journal.length,
      capUsd: 2,
      spendUsd: cost.costUsd,
    },
    children,
    attempts: [
      { rootId: 'root', generation: 1, ownerPid: 99, processIdentity: 'boot:99', state: 'drained' },
    ],
    calls: [
      {
        rootId: 'root',
        generation: 1,
        childId: 'child',
        turnOrdinal: 1,
        actorIndex: 0,
        callId: 'call',
        state: 'committed',
      },
    ],
    costs: [cost],
    transcripts: transcript ? [transcript] : [],
    outcomes,
  };
}
function replaceEntry(
  h: StrictV2History,
  index: number,
  change: (entry: StrictV2JournalEntry) => void,
): void {
  const entry = JSON.parse(h.journal[index].json) as StrictV2JournalEntry;
  change(entry);
  h.journal[index] = strictV2Encode(entry);
  h.operationReceipts[index].journalSha256 = h.journal[index].sha256;
  for (let i = index + 1; i < h.journal.length; i++) {
    const next = JSON.parse(h.journal[i].json) as StrictV2JournalEntry;
    next.previousSha256 = h.journal[i - 1].sha256;
    h.journal[i] = strictV2Encode(next);
    h.operationReceipts[i].journalSha256 = h.journal[i].sha256;
  }
}
function replaceSnapshot(h: StrictV2History, change: (snapshot: StrictV2Snapshot) => void): void {
  const snapshot = strictV2Decode(h.snapshot) as StrictV2Snapshot;
  change(snapshot);
  h.snapshot = strictV2Encode(snapshot);
  replaceEntry(h, 0, (entry) => {
    if (entry.event.type !== 'launch') throw new Error('Expected launch');
    entry.event.snapshotSha256 = h.snapshot.sha256;
  });
}
describe('v2 pure replay seam (not production admission)', () => {
  it('rejects rehashed proxy snapshot rates while retaining historical catalog evidence', () => {
    const frozen = freezeStrictV2ProxyPricing({
      provider: 'litellm',
      model: 'openai/gpt-6-astra',
      validFrom: '2026-11-14',
      validThrough: '2026-11-14',
      maxInputTokens: 300_000,
      maxOutputTokens: 100,
      cacheMode: 'included-in-input-no-storage',
    });
    if (!frozen.ok) throw new Error(frozen.reason);
    const rates = historicalStrictV2ProxyRates(frozen.value);
    if (!rates) throw new Error('Missing retained proxy rates');
    const history = fixture(false, 7);
    replaceSnapshot(history, (snapshot) => {
      snapshot.run.root.started_at = '2026-11-14T00:00:00.000Z';
      snapshot.run.provider.provider = 'litellm';
      snapshot.run.provider.model = frozen.value.model;
      snapshot.pricing = { version: 'token-v1', ...rates, policy: { ...frozen.value } };
      snapshot.run.pricing = structuredClone(snapshot.pricing);
    });
    const cost = {
      ...history.costs[0],
      timestamp: '2026-11-14T12:00:00.000Z',
      provider: 'litellm',
      model: frozen.value.model,
      costUsd: (7 * rates.inputUsdPerMillion) / 1_000_000,
    };
    history.costs[0] = cost;
    history.root.spendUsd = cost.costUsd;
    replaceEntry(history, 3, (entry) => {
      if (entry.event.type !== 'success') throw new Error('Expected success');
      entry.event.cost = { ...cost, inputTokens: 7, outputTokens: 0 };
    });
    expect(validateStrictV2History(history, binding).ok).toBe(true);
    const entry = capabilityTable.get('gpt-6-astra')!;
    const original = entry.pricing;
    try {
      entry.pricing = { schedules: [{ contextBands: [{ inputPerMTok: 1, outputPerMTok: 1 }] }] };
      expect(validateStrictV2History(history, binding).ok).toBe(true);
      for (const field of ['inputUsdPerMillion', 'outputUsdPerMillion'] as const) {
        const changed = structuredClone(history);
        replaceSnapshot(changed, (snapshot) => {
          snapshot.pricing[field] = 0;
          snapshot.run.pricing = structuredClone(snapshot.pricing);
        });
        expect(validateStrictV2History(changed, binding).ok).toBe(false);
      }
    } finally {
      entry.pricing = original;
    }
  });
  it('replays retained direct pricing after a catalog change and rejects rehashed rate tampering', () => {
    const frozen = freezeStrictV2Pricing({
      provider: 'openai',
      model: 'gpt-6-astra',
      validFrom: '2026-11-14',
      validThrough: '2026-11-14',
      maxInputTokens: 300_000,
      maxOutputTokens: 100,
      cacheMode: 'included-in-input-no-storage',
    });
    if (!frozen.ok) throw new Error(frozen.reason);
    const estimate = estimateStrictV2Pricing(frozen.value, {
      inputTokens: 7,
      outputTokens: 0,
      date: '2026-11-14',
    });
    if (!estimate.ok) throw new Error(estimate.reason);
    const history = fixture(false, 7);
    const pricing = {
      version: 'token-v1' as const,
      inputUsdPerMillion: frozen.value.inputUsdPerMillion,
      outputUsdPerMillion: frozen.value.outputUsdPerMillion,
      policy: { ...frozen.value, sourceUrls: [...frozen.value.sourceUrls] },
    };
    replaceSnapshot(history, (snapshot) => {
      snapshot.run.root.started_at = '2026-11-14T00:00:00.000Z';
      snapshot.run.provider.model = frozen.value.model;
      snapshot.pricing = pricing;
      snapshot.run.pricing = pricing;
    });
    const cost = {
      ...history.costs[0],
      timestamp: '2026-11-14T12:00:00.000Z',
      model: frozen.value.model,
      costUsd: estimate.value.costUsd,
    };
    history.costs[0] = cost;
    history.root.spendUsd = cost.costUsd;
    replaceEntry(history, 3, (entry) => {
      if (entry.event.type !== 'success') throw new Error('Expected success');
      entry.event.cost = { ...cost, inputTokens: 7, outputTokens: 0 };
    });
    expect(validateStrictV2History(history, binding).ok).toBe(true);
    const entry = capabilityTable.get(frozen.value.model)!;
    const original = entry.pricing;
    try {
      entry.pricing = { schedules: [{ contextBands: [{ inputPerMTok: 1, outputPerMTok: 1 }] }] };
      expect(validateStrictV2History(history, binding).ok).toBe(true);
      replaceSnapshot(history, (snapshot) => {
        snapshot.pricing.inputUsdPerMillion = 1;
        snapshot.pricing.policy!.inputUsdPerMillion = 1;
        snapshot.run.pricing = structuredClone(snapshot.pricing);
      });
      expect(validateStrictV2History(history, binding).ok).toBe(false);
    } finally {
      entry.pricing = original;
    }
  });
  it('agrees with the existing database encoding on representative values', () => {
    for (const value of [null, { z: ['á', -0, 1e-7], a: { x: true } }, ['😀', 10]]) {
      const encoded = strictV2Encode(value);
      expect(encoded).toEqual({ json: canonicalJson(value), sha256: canonicalJsonSha256(value) });
      expect(strictV2Decode(encoded)).toEqual(JSON.parse(encoded.json));
    }
  });
  it('accepts an explicitly costed zero-token call', () => {
    expect(validateStrictV2History(fixture(false, 0), binding)).toMatchObject({
      ok: true,
      spendUsd: 0,
    });
  });
  it.each([true, false])('replays a fully costed offline mock call with visible=%s', (visible) => {
    expect(
      validateStrictV2History(fixture(visible, 7, false, true), {
        ...binding,
        credentialScope: '',
      }),
    ).toMatchObject({ ok: true, spendUsd: 0 });
  });
  it('rejects mock snapshots with network, credentials, options, or nonzero prices', () => {
    const changes: Array<(snapshot: StrictV2Snapshot) => void> = [
      (snapshot) => {
        snapshot.run.provider.baseUrl = 'https://example.test/v1';
      },
      (snapshot) => {
        snapshot.run.provider.model = 'another-model';
      },
      (snapshot) => {
        snapshot.run.provider.credentialScope = 'account:1';
      },
      (snapshot) => {
        snapshot.run.provider.extraBody = { custom: true };
      },
      (snapshot) => {
        snapshot.pricing.inputUsdPerMillion = 1;
        snapshot.run.pricing.inputUsdPerMillion = 1;
      },
      (snapshot) => {
        snapshot.pricing.outputUsdPerMillion = 1;
        snapshot.run.pricing.outputUsdPerMillion = 1;
      },
    ];
    for (const change of changes) {
      const history = fixture(false, 0, false, true);
      replaceSnapshot(history, change);
      expect(validateStrictV2History(history, { ...binding, credentialScope: '' }).ok).toBe(false);
    }
  });
  it('rejects mismatched mock binding and incomplete or forged mock costs', () => {
    const history = fixture(false, 0, false, true);
    const mockBinding = { ...binding, credentialScope: '' };
    expect(validateStrictV2History(history, binding).ok).toBe(false);
    for (const change of [
      (cost: StrictV2History['costs'][number]) => {
        cost.provider = 'openai';
      },
      (cost: StrictV2History['costs'][number]) => {
        cost.model = 'other';
      },
      (cost: StrictV2History['costs'][number]) => {
        cost.costUsd = 1;
      },
      (cost: StrictV2History['costs'][number]) => {
        cost.inputTokens = -1;
      },
    ]) {
      const changed = structuredClone(history);
      change(changed.costs[0]);
      replaceEntry(changed, 3, (entry) => {
        if (entry.event.type !== 'success') throw new Error('Expected success');
        entry.event.cost = { ...entry.event.cost, ...changed.costs[0] };
      });
      changed.root.spendUsd = changed.costs[0].costUsd;
      expect(validateStrictV2History(changed, mockBinding).ok).toBe(false);
    }
    const missing = structuredClone(history);
    missing.costs = [];
    expect(validateStrictV2History(missing, mockBinding).ok).toBe(false);
  });
  it('does not accept real provider snapshots with mock-only binding', () => {
    const history = fixture(false, 0);
    replaceSnapshot(history, (snapshot) => {
      snapshot.run.provider.credentialScope = '';
    });
    expect(validateStrictV2History(history, { ...binding, credentialScope: '' }).ok).toBe(false);
  });
  it.each([true, false])(
    'accepts consistent costed visible=%s safe-boundary histories',
    (visible) => {
      expect(validateStrictV2History(fixture(visible), binding)).toMatchObject({
        ok: true,
        spendUsd: 0.000001,
      });
    },
  );
  it('verifies a stopped child outcome beside an unfinished child', () => {
    const h = fixture(false, 1, true);
    expect(validateStrictV2History(h, binding).ok).toBe(true);
    h.outcomes[0].dispositivo = 'forged';
    expect(validateStrictV2History(h, binding).ok).toBe(false);
  });
  it('rejects a child terminal flag inconsistent with its replayed checkpoint', () => {
    const h = fixture(false, 1, true);
    expect(validateStrictV2History(h, binding).ok).toBe(true);
    h.children[1].terminal = false;
    expect(validateStrictV2History(h, binding).ok).toBe(false);
    h.children[1].terminal = true;
    h.children[0].terminal = true;
    expect(validateStrictV2History(h, binding).ok).toBe(false);
  });
  it('rejects changed snapshots and scope binding', () => {
    const h = fixture(true);
    h.snapshot.sha256 = '0'.repeat(64);
    expect(validateStrictV2History(h, binding).ok).toBe(false);
    expect(
      validateStrictV2History(fixture(true), { ...binding, credentialScope: 'other' }).ok,
    ).toBe(false);
  });
  it('rejects journal gaps, receipt omissions and checkpoint forgery', () => {
    const h = fixture(true);
    h.operationReceipts.pop();
    expect(validateStrictV2History(h, binding).ok).toBe(false);
    const g = fixture(true);
    replaceEntry(g, 2, (e) => {
      e.revision = 7;
    });
    expect(validateStrictV2History(g, binding).ok).toBe(false);
    const c = fixture(true);
    c.children[0].checkpoint.sha256 = '0'.repeat(64);
    expect(validateStrictV2History(c, binding).ok).toBe(false);
  });
  it('rejects a dispatch without success even if the owner is drained', () => {
    const h = fixture(false);
    const cp = JSON.parse(h.children[0].checkpoint.json) as ChildCheckpoint;
    const snapshot = strictV2Decode(h.snapshot) as StrictV2Snapshot;
    const machine = createMachineState(snapshot.run.procedure, snapshot.run.root.profile, []);
    machine.status = 'running';
    cp.openTurn = openStrictTurn(advanceTurn(machine)!, () => 1);
    cp.machine = save(machine, 1);
    cp.openTurn!.actors[0].progress = { state: 'dispatched', callId: 'call' };
    cp.revision = 3;
    h.children[0].checkpoint = strictV2Encode(cp);
    h.calls[0].state = 'dispatched';
    h.costs = [];
    h.root.spendUsd = 0;
    h.journal.splice(3, 2);
    h.operationReceipts.splice(3, 2);
    h.root.revision -= 2;
    for (let i = 3; i < h.journal.length; i++)
      replaceEntry(h, i, (e) => {
        e.revision = i + 1;
        e.previousSha256 = h.journal[i - 1].sha256;
      });
    expect(validateStrictV2History(h, binding).ok).toBe(false);
  });
  it('rejects altered cost, visibility, outcome and foreign publications', () => {
    const c = fixture(true);
    c.costs[0].costUsd = 0;
    expect(validateStrictV2History(c, binding).ok).toBe(false);
    const v = fixture(false);
    v.transcripts = fixture(true).transcripts;
    expect(validateStrictV2History(v, binding).ok).toBe(false);
    const o = fixture(true);
    o.outcomes.push({
      run_id: 'child',
      procedure_id: 'p',
      fatti: '',
      diritto: '',
      motivazione: '',
      dispositivo: '',
      normalized_outcome: 'partial',
      labelled_simulata: true,
    });
    expect(validateStrictV2History(o, binding).ok).toBe(false);
  });
  it('checks lifetime spend before a dispatch at and below the cap', () => {
    const h = fixture(false);
    const snapshot = strictV2Decode(h.snapshot) as StrictV2Snapshot;
    const cp = strictV2Decode(h.children[0].checkpoint) as ChildCheckpoint;
    const turnMachine = createMachineState(snapshot.run.procedure, snapshot.run.root.profile, []);
    turnMachine.status = 'running';
    cp.openTurn = openStrictTurn(advanceTurn(turnMachine)!, () => 1);
    cp.openTurn!.actors[0].progress = { state: 'pending' };
    const state: StrictV2ReplayState = {
      snapshot,
      children: new Map([['child', cp]]),
      attempts: [{ ...h.attempts[0], state: 'active' }],
      calls: [],
      costs: h.costs,
      transcripts: [],
      outcomes: [],
      capRefused: false,
      status: 'running',
    };
    const next = structuredClone(cp);
    next.openTurn!.actors[0].progress = { state: 'dispatched', callId: 'new-call' };
    next.revision++;
    const event = {
      type: 'dispatch' as const,
      childId: 'child',
      preRevision: cp.revision,
      actorIndex: 0,
      callId: 'new-call',
      checkpointSha256: strictV2Encode(next).sha256,
    };
    snapshot.run.root.cost_cap_usd = h.costs[0].costUsd;
    expect(() => replayStrictV2Event(state, event, 1)).toThrow(/transition/);
    const closed = structuredClone(cp);
    closed.openTurn = null;
    state.children.set('child', closed);
    expect(() =>
      replayStrictV2Event(
        state,
        { type: 'open', childId: 'child', preRevision: closed.revision, checkpointSha256: '' },
        1,
      ),
    ).toThrow(/transition/);
    state.children.set('child', cp);
    snapshot.run.root.cost_cap_usd = h.costs[0].costUsd + 1;
    const bound = {
      version: 'strict-dispatch-bound-v1' as const,
      bodySha256: 'a'.repeat(64),
      requestBytes: 10,
      costUpperBoundUsd: 1.01,
    };
    expect(() => replayStrictV2Event(state, { ...event, bound }, 1)).toThrow(/transition/);
    expect(() =>
      replayStrictV2Event(state, { ...event, bound: { ...bound, bodySha256: 'invalid' } }, 1),
    ).toThrow(/transition/);
    expect(() =>
      replayStrictV2Event(state, { ...event, bound: { ...bound, costUpperBoundUsd: 0.5 } }, 1),
    ).not.toThrow();
  });
  it('rejects a fabricated cap stop even when its checkpoint and journal are rehashed', () => {
    const h = fixture(false, 1, true);
    const cp = strictV2Decode(h.children[1].checkpoint) as ChildCheckpoint;
    cp.machine.status = 'stopped_at_cap';
    cp.terminal!.status = 'stopped_at_cap';
    h.children[1].checkpoint = strictV2Encode(cp);
    replaceEntry(h, 5, (entry) => {
      if (entry.event.type !== 'finish') throw new Error('Expected finish');
      entry.event.status = 'stopped_at_cap';
      entry.event.checkpointSha256 = h.children[1].checkpoint.sha256;
    });
    expect(validateStrictV2History(h, binding).ok).toBe(false);
    const snapshot = strictV2Decode(h.snapshot) as StrictV2Snapshot;
    snapshot.run.root.cost_cap_usd = h.root.spendUsd;
    h.snapshot = strictV2Encode(snapshot);
    h.root.capUsd = h.root.spendUsd;
    replaceEntry(h, 0, (entry) => {
      if (entry.event.type !== 'launch') throw new Error('Expected launch');
      entry.event.snapshotSha256 = h.snapshot.sha256;
    });
    expect(validateStrictV2History(h, binding).ok).toBe(true);
  });
  it('rejects illegal machine transitions even with rehashed journal and receipts', () => {
    const h = fixture(true);
    replaceEntry(h, 2, (e) => {
      if (e.event.type === 'dispatch') e.event.actorIndex = 1;
    });
    expect(validateStrictV2History(h, binding).ok).toBe(false);
  });
});
