import type { ChildCheckpoint } from '../types/run-store.js';
import type {
  StrictV2Compatibility,
  StrictV2History,
  StrictV2JournalEntry,
  StrictV2ReplayState,
  StrictV2Snapshot,
} from '../types/strict-v2-history.js';
import { createMachineState } from './state-machine.js';
import { save } from './strict-worker-state.js';
import { strictV2Decode, strictV2Encode } from '../types/strict-v2-canonical.js';
import { replayHasUnsettledCalls, replayStrictV2Event } from './strict-validator-v2-replay.js';
import {
  verifyHistoricalStrictV2Pricing,
  verifyStrictV2ProxyPricing,
} from './strict-v2-pricing.js';
import { verifyHistoricalStrictV2ProxyRates } from './strict-v2-proxy-pricing-history.js';

type StrictV2Validation =
  { ok: true; historySha256: string; spendUsd: number } | { ok: false; reason: string };
function insist(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid history');
}
function same(a: unknown, b: unknown): boolean {
  return strictV2Encode(a).json === strictV2Encode(b).json;
}
function exact(value: object, keys: string[]): boolean {
  return same(Object.keys(value).sort(), keys.sort());
}
function safeEndpoint(url: string): boolean {
  const parsed = new URL(url);
  return (
    ['http:', 'https:'].includes(parsed.protocol) &&
    !parsed.username &&
    !parsed.password &&
    !parsed.search &&
    !parsed.hash
  );
}
function containsSecrets(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(containsSecrets);
  return Object.entries(value).some(
    ([key, v]) =>
      /^(api[_-]?key|authorization|password|secret|access[_-]?token|bearer)$/i.test(key) ||
      containsSecrets(v),
  );
}
function validatePricing(snapshot: StrictV2Snapshot, compatibility: StrictV2Compatibility): void {
  const { run, pricing } = snapshot;
  insist(
    run.version === 1 &&
      run.engineRevision === snapshot.engineRevision &&
      compatibility.engineRevision === snapshot.engineRevision &&
      compatibility.pricingVersion === 'token-v1',
  );
  insist(
    pricing &&
      exact(
        pricing,
        'policy' in pricing
          ? ['version', 'inputUsdPerMillion', 'outputUsdPerMillion', 'policy']
          : ['version', 'inputUsdPerMillion', 'outputUsdPerMillion'],
      ) &&
      pricing.version === 'token-v1' &&
      [pricing.inputUsdPerMillion, pricing.outputUsdPerMillion].every(
        (n) => Number.isFinite(n) && n >= 0 && n <= 1e6,
      ) &&
      same(run.pricing, pricing),
  );
  if ('policy' in pricing) {
    const policy = pricing.policy;
    insist(verifyHistoricalStrictV2Pricing(policy) || verifyStrictV2ProxyPricing(policy));
    insist(
      policy.provider === run.provider.provider &&
        policy.model === run.provider.model &&
        policy.maxOutputTokens === run.provider.maxTokens &&
        typeof run.root.started_at === 'string' &&
        policy.validFrom === run.root.started_at.slice(0, 10) &&
        (policy.version === 'proxy-estimate-v1'
          ? verifyHistoricalStrictV2ProxyRates(policy, pricing)
          : policy.inputUsdPerMillion === pricing.inputUsdPerMillion &&
            policy.outputUsdPerMillion === pricing.outputUsdPerMillion),
    );
  }
}
function validateProvider(snapshot: StrictV2Snapshot, compatibility: StrictV2Compatibility): void {
  const { run } = snapshot;
  const provider = run.provider;
  insist(
    provider &&
      exact(provider, [
        'provider',
        'baseUrl',
        'model',
        'maxTokens',
        'maxTokensField',
        'temperature',
        'stream',
        'streamUsage',
        'timeoutMs',
        'extraBody',
        'credentialScope',
      ]),
  );
  insist(
    typeof provider.credentialScope === 'string' &&
      provider.credentialScope === compatibility.credentialScope,
  );
  if (provider.provider === 'mock') {
    insist(
      provider.baseUrl === '' &&
        provider.model === 'mock' &&
        provider.credentialScope === '' &&
        exact(provider.extraBody, []) &&
        snapshot.pricing.inputUsdPerMillion === 0 &&
        snapshot.pricing.outputUsdPerMillion === 0,
    );
  } else {
    insist(
      ['openai', 'anthropic', 'litellm'].includes(provider.provider) &&
        typeof provider.model === 'string' &&
        !!provider.model &&
        safeEndpoint(provider.baseUrl) &&
        !!provider.credentialScope,
    );
  }
  insist(
    Number.isSafeInteger(provider.maxTokens) &&
      provider.maxTokens > 0 &&
      provider.maxTokens <= 1e7 &&
      Number.isSafeInteger(provider.timeoutMs) &&
      provider.timeoutMs > 0 &&
      provider.timeoutMs <= 86400000 &&
      ['max_tokens', 'max_completion_tokens'].includes(provider.maxTokensField),
  );
  insist(
    (provider.temperature === null ||
      (Number.isFinite(provider.temperature) &&
        provider.temperature >= 0 &&
        provider.temperature <= 2)) &&
      typeof provider.stream === 'boolean' &&
      typeof provider.streamUsage === 'boolean' &&
      !containsSecrets(run),
  );
}
function validateRun(snapshot: StrictV2Snapshot): void {
  const run = snapshot.run,
    root = run.root;
  insist(
    root &&
      typeof root.id === 'string' &&
      !!root.id &&
      root.status === 'running' &&
      Number.isSafeInteger(root.n_runs) &&
      root.n_runs > 0 &&
      root.n_runs <= 1000 &&
      Number.isFinite(root.cost_cap_usd) &&
      root.cost_cap_usd > 0 &&
      root.cost_cap_usd <= 1e9 &&
      root.total_spend_usd === 0,
  );
  insist(
    Array.isArray(run.children) &&
      run.children.length === root.n_runs &&
      new Set(run.children.map((c) => c.id)).size === root.n_runs &&
      run.children.every(
        (c) =>
          c.id &&
          c.id !== root.id &&
          c.case_id === root.case_id &&
          c.procedure_id === root.procedure_id &&
          c.procedure_version === root.procedure_version &&
          c.status === 'running',
      ),
  );
  insist(
    run.dossier.case_id === root.case_id &&
      run.dossier.finalized &&
      run.procedure.id === root.procedure_id &&
      run.procedure.version === root.procedure_version &&
      Array.isArray(run.procedure.phases) &&
      Array.isArray(run.procedure.roles),
  );
}
function validateSnapshot(snapshot: StrictV2Snapshot, compatibility: StrictV2Compatibility): void {
  insist(
    snapshot &&
      exact(snapshot, ['protocol', 'origin', 'engineRevision', 'pricing', 'run']) &&
      snapshot.protocol === 2 &&
      snapshot.origin === 'strict-initial-launch' &&
      snapshot.engineRevision === 'strict-worker-v1',
  );
  validatePricing(snapshot, compatibility);
  validateProvider(snapshot, compatibility);
  validateRun(snapshot);
}
export function initialStrictV2Replay(snapshot: StrictV2Snapshot): StrictV2ReplayState {
  const children = new Map<string, ChildCheckpoint>();
  for (const config of snapshot.run.children) {
    const machine = createMachineState(snapshot.run.procedure, config.profile, config.axes);
    machine.status = 'running';
    children.set(config.id, {
      version: 1,
      childId: config.id,
      revision: 1,
      machine: save(machine, 0),
      openTurn: null,
      terminal: null,
    });
  }
  return {
    snapshot,
    children,
    attempts: [],
    calls: [],
    costs: [],
    transcripts: [],
    outcomes: [],
    capRefused: false,
    status: 'running',
  };
}
function readJournal(history: StrictV2History, state: StrictV2ReplayState): void {
  const ids = new Set<string>();
  let previous: string | null = null;
  for (const [index, bytes] of history.journal.entries()) {
    const entry = strictV2Decode(bytes) as StrictV2JournalEntry;
    insist(
      entry &&
        exact(entry, [
          'version',
          'rootId',
          'revision',
          'generation',
          'operationId',
          'previousSha256',
          'event',
        ]) &&
        entry.version === 2 &&
        entry.rootId === state.snapshot.run.root.id &&
        entry.revision === index + 1 &&
        entry.generation === 1 &&
        typeof entry.operationId === 'string' &&
        !!entry.operationId &&
        !ids.has(entry.operationId) &&
        entry.previousSha256 === previous,
    );
    insist(
      index !== 0 ||
        (entry.event.type === 'launch' && entry.event.snapshotSha256 === history.snapshot.sha256),
    );
    const receipts = history.operationReceipts.filter((r) => r.operationId === entry.operationId);
    insist(
      receipts.length === 1 &&
        exact(receipts[0], ['operationId', 'journalSha256']) &&
        receipts[0].journalSha256 === bytes.sha256,
    );
    replayStrictV2Event(state, entry.event, entry.generation);
    ids.add(entry.operationId);
    previous = bytes.sha256;
  }
  insist(history.journal.length > 0 && history.operationReceipts.length === ids.size);
}
function projections(history: StrictV2History, state: StrictV2ReplayState): number {
  const root = state.snapshot.run.root;
  insist(
    history.children.length === state.children.size &&
      new Set(history.children.map((c) => c.childId)).size === state.children.size,
  );
  for (const child of history.children) {
    const cp = state.children.get(child.childId);
    insist(
      exact(child, ['childId', 'parentId', 'terminal', 'checkpoint']) &&
        cp &&
        child.parentId === root.id &&
        child.terminal === (cp.terminal !== null) &&
        same(strictV2Decode(child.checkpoint), cp),
    );
  }
  const by = <T>(array: T[], key: (item: T) => string): T[] =>
    [...array].sort((a, b) => key(a).localeCompare(key(b)));
  insist(
    same(
      by(history.attempts, (a) => String(a.generation)),
      state.attempts,
    ) &&
      same(
        by(history.calls, (c) => c.callId),
        by(state.calls, (c) => c.callId),
      ) &&
      same(
        by(history.costs, (c) => c.id),
        by(state.costs, (c) => c.id),
      ) &&
      same(
        by(history.transcripts, (t) => t.id),
        by(state.transcripts, (t) => t.id),
      ) &&
      same(
        by(history.outcomes, (o) => o.run_id),
        by(state.outcomes, (o) => o.run_id),
      ),
  );
  const spend = state.costs.reduce((sum, cost) => sum + cost.costUsd, 0);
  insist(
    Number.isFinite(spend) &&
      exact(history.root, ['id', 'status', 'revision', 'capUsd', 'spendUsd']) &&
      history.root.id === root.id &&
      history.root.status === state.status &&
      history.root.revision === history.journal.length &&
      history.root.capUsd === root.cost_cap_usd &&
      history.root.spendUsd === spend,
  );
  return spend;
}
/** Pure replay of the explicitly supported v2 subset. A successful result means the supplied
 * rows are mutually consistent, not that an unimplemented collector, owner liveness, storage
 * durability, credential binding or admission transaction has been verified. Never use this
 * alone to enable production resume. OS-level database/schema rewriting is outside the threat model. */
export function validateStrictV2History(
  history: StrictV2History,
  compatibility: StrictV2Compatibility,
): StrictV2Validation {
  return validateHistory(history, compatibility, 'diagnostic');
}

/** Experimental worker read validation; it does not authorize launch or resume. */
export function validateStrictV2ActiveHistory(
  history: StrictV2History,
  compatibility: StrictV2Compatibility,
): StrictV2Validation {
  return validateHistory(history, compatibility, 'active');
}

/** Semantic replay only; success does not authorize admission or root settlement. */
export function validateStrictV2TerminalHistory(
  history: StrictV2History,
  compatibility: StrictV2Compatibility,
): StrictV2Validation {
  return validateHistory(history, compatibility, 'terminal');
}

function validateHistory(
  history: StrictV2History,
  compatibility: StrictV2Compatibility,
  mode: 'diagnostic' | 'active' | 'terminal',
): StrictV2Validation {
  try {
    insist(
      history &&
        exact(history, [
          'snapshot',
          'journal',
          'operationReceipts',
          'root',
          'children',
          'attempts',
          'calls',
          'costs',
          'transcripts',
          'outcomes',
        ]) &&
        compatibility &&
        exact(compatibility, ['engineRevision', 'pricingVersion', 'credentialScope']),
    );
    const snapshot = strictV2Decode(history.snapshot) as StrictV2Snapshot;
    validateSnapshot(snapshot, compatibility);
    const state = initialStrictV2Replay(snapshot);
    readJournal(history, state);
    const spendUsd = projections(history, state);
    insist(state.attempts.length === 1 && !replayHasUnsettledCalls(state.calls));
    if (mode === 'active') {
      insist(state.status === 'running' && state.attempts[0].state === 'active');
    } else if (mode === 'terminal') {
      insist(
        state.status === 'running' &&
          state.attempts[0].state === 'drained' &&
          [...state.children.values()].every((child) => child.terminal !== null),
      );
    } else {
      insist(
        ((state.status === 'errored' && state.attempts[0].state !== 'active') ||
          (state.status === 'running' && state.attempts[0].state === 'drained')) &&
          [...state.children.values()].every(
            (child) => child.terminal || child.openTurn === null,
          ) &&
          [...state.children.values()].some((c) => !c.terminal),
      );
    }
    return { ok: true, historySha256: strictV2Encode(history.journal).sha256, spendUsd };
  } catch {
    return { ok: false, reason: 'Invalid, unsupported, or uncertain strict history' };
  }
}
