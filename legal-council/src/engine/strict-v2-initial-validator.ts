import type { ChildCheckpoint } from '../types/run-store.js';
import type { StrictV2Snapshot } from '../types/strict-v2-history.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import { createMachineState } from './state-machine.js';
import { save } from './strict-worker-state.js';
import { verifyStrictV2Pricing, verifyStrictV2ProxyPricing } from './strict-v2-pricing.js';
import {
  id,
  json,
  list,
  money,
  nat,
  obj,
  one,
  optionalText,
  requireThat,
  stringList,
  text,
} from './validation-primitives.js';

function same(left: unknown, right: unknown): boolean {
  return strictV2Encode(left).json === strictV2Encode(right).json;
}

function noSecretFields(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    requireThat(
      !/^(api[_-]?key|authorization|password|secret|access[_-]?token|bearer)$/i.test(key),
    );
    noSecretFields(child);
  }
}

function rolesOf(value: unknown): Set<string> {
  list(value);
  requireThat(value.length > 0);
  const roles = new Set<string>();
  for (const role of value) {
    obj(role, ['id', 'kind', 'selectable'], ['optional', 'note']);
    id(role.id);
    requireThat(!roles.has(role.id));
    roles.add(role.id);
    one(role.kind, ['party_counsel', 'judge', 'prosecutor', 'party', 'expert', 'witness']);
    requireThat(typeof role.selectable === 'boolean');
    if ('optional' in role) requireThat(typeof role.optional === 'boolean');
    optionalText(role, ['note']);
  }
  return roles;
}

function turnsOf(value: unknown, roles: Set<string>): void {
  list(value);
  for (const turn of value) {
    obj(turn, ['actor', 'act'], ['schema', 'when', 'optional', 'guarantee', 'note']);
    id(turn.act);
    optionalText(turn, ['schema', 'when', 'guarantee', 'note']);
    if ('optional' in turn) requireThat(typeof turn.optional === 'boolean');
    if ('when' in turn)
      requireThat(
        typeof turn.when === 'string' &&
          /^(true|false|evidence_contest|judge_role\s*==\s*"?(active|referee)"?|procedure_type\s*==\s*"?\w+"?)$/.test(
            turn.when,
          ),
      );
    const actors = typeof turn.actor === 'string' ? [turn.actor] : turn.actor;
    list(actors);
    requireThat(actors.length > 0 && new Set(actors).size === actors.length);
    for (const actor of actors) {
      id(actor);
      requireThat(roles.has(actor));
    }
  }
}

function phasesOf(value: unknown, roles: Set<string>): void {
  list(value);
  requireThat(value.length > 0);
  const phases = new Set<string>();
  for (const phase of value) {
    obj(
      phase,
      ['id', 'medium', 'turns'],
      ['ref', 'fidelity', 'simultaneous', 'rounds', 'compressed', 'visible_in_transcript'],
    );
    id(phase.id);
    requireThat(!phases.has(phase.id));
    phases.add(phase.id);
    one(phase.medium, ['written', 'oral', 'ruling']);
    optionalText(phase, ['ref', 'compressed']);
    if ('fidelity' in phase) {
      list(phase.fidelity);
      phase.fidelity.forEach((fidelity) => one(fidelity, ['full', 'compressed']));
    }
    if ('simultaneous' in phase) requireThat(phase.simultaneous === true);
    if ('visible_in_transcript' in phase)
      requireThat(typeof phase.visible_in_transcript === 'boolean');
    if ('rounds' in phase) {
      list(phase.rounds);
      for (const round of phase.rounds) {
        obj(round, ['t_minus_days', 'content']);
        requireThat(typeof round.t_minus_days === 'number' && Number.isFinite(round.t_minus_days));
        text(round.content);
      }
    }
    turnsOf(phase.turns, roles);
  }
}

function procedureOf(value: unknown): void {
  obj(
    value,
    ['id', 'version', 'label_it', 'roles', 'phases', 'outcome'],
    ['type', 'applies_if', 'law_basis', 'legal_areas_hint', 'start_input'],
  );
  id(value.id);
  requireThat(
    typeof value.version === 'number' && Number.isFinite(value.version) && value.version > 0,
  );
  text(value.label_it);
  optionalText(value, ['type', 'applies_if', 'law_basis', 'start_input']);
  if ('legal_areas_hint' in value) stringList(value.legal_areas_hint);
  obj(
    value.outcome,
    ['raw'],
    ['presentation_sections', 'dispositivo', 'normalized', 'civil_statuizioni'],
  );
  id(value.outcome.raw);
  for (const key of ['presentation_sections', 'civil_statuizioni'])
    if (key in value.outcome) stringList(value.outcome[key]);
  if ('dispositivo' in value.outcome) {
    const dispositivo = value.outcome.dispositivo;
    if (Array.isArray(dispositivo)) stringList(dispositivo);
    else {
      obj(dispositivo, ['condanna', 'assoluzione']);
      stringList(dispositivo.condanna);
      stringList(dispositivo.assoluzione);
    }
  }
  if ('normalized' in value.outcome) {
    const normalized = value.outcome.normalized;
    if (Array.isArray(normalized)) stringList(normalized);
    else {
      obj(normalized, ['penal_part', 'civil_part']);
      stringList(normalized.penal_part);
      stringList(normalized.civil_part);
    }
  }
  phasesOf(value.phases, rolesOf(value.roles));
}

function profileOf(value: unknown): void {
  obj(value, ['fidelity', 'medium', 'judge_role', 'evidence_contest', 'length']);
  one(value.fidelity, ['full', 'compressed']);
  one(value.medium, ['written', 'oral', 'both']);
  one(value.judge_role, ['referee', 'active']);
  one(value.length, ['concise', 'standard', 'detailed']);
  requireThat(typeof value.evidence_contest === 'boolean');
}

function axesOf(value: unknown): void {
  list(value);
  const kinds = new Set<unknown>();
  for (const axis of value) {
    obj(axis, [
      'kind',
      'derived_value',
      'label',
      'user_override',
      'effective_value',
      'prompt_fragment',
    ]);
    one(axis.kind, ['judge', 'opposing', 'procedural']);
    requireThat(!kinds.has(axis.kind));
    kinds.add(axis.kind);
    [axis.derived_value, axis.label, axis.effective_value, axis.prompt_fragment].forEach(text);
    requireThat(typeof axis.user_override === 'boolean');
  }
}

function configOf(value: unknown): void {
  obj(value, [
    'id',
    'case_id',
    'procedure_id',
    'procedure_version',
    'n_runs',
    'profile',
    'axes',
    'name',
    'cost_estimate_usd',
    'cost_cap_usd',
    'status',
    'started_at',
    'completed_at',
    'total_spend_usd',
  ]);
  [value.id, value.case_id, value.procedure_id, value.started_at].forEach(id);
  requireThat(
    typeof value.procedure_version === 'number' &&
      Number.isFinite(value.procedure_version) &&
      value.procedure_version > 0,
  );
  nat(value.n_runs);
  requireThat(value.n_runs > 0 && value.n_runs <= 1000);
  profileOf(value.profile);
  axesOf(value.axes);
  text(value.name);
  money(value.cost_estimate_usd);
  money(value.cost_cap_usd);
  requireThat(value.cost_cap_usd > 0 && value.cost_cap_usd <= 1e9);
  requireThat(
    value.status === 'running' && value.completed_at === null && value.total_spend_usd === 0,
  );
}

function providerOf(value: unknown): void {
  obj(value, [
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
  ]);
  one(value.provider, ['openai', 'anthropic', 'litellm', 'mock']);
  if (value.provider === 'mock') {
    requireThat(value.baseUrl === '' && value.model === 'mock' && value.credentialScope === '');
  } else {
    id(value.model);
    id(value.credentialScope);
    text(value.baseUrl);
    const url = new URL(value.baseUrl);
    requireThat(
      ['http:', 'https:'].includes(url.protocol) &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        /^\/(?:v\d+\/?|)$/.test(url.pathname),
    );
    requireThat(
      !/(?:api[_-]?key|token|secret|password|credential|bearer|sk-)/i.test(
        value.model + url.hostname,
      ),
    );
  }
  nat(value.maxTokens);
  nat(value.timeoutMs);
  requireThat(
    value.maxTokens > 0 &&
      value.maxTokens <= 1e7 &&
      value.timeoutMs > 0 &&
      value.timeoutMs <= 86400000,
  );
  one(value.maxTokensField, ['max_tokens', 'max_completion_tokens']);
  requireThat(
    value.temperature === null ||
      (typeof value.temperature === 'number' &&
        Number.isFinite(value.temperature) &&
        value.temperature >= 0 &&
        value.temperature <= 2),
  );
  requireThat(typeof value.stream === 'boolean' && typeof value.streamUsage === 'boolean');
  obj(value.extraBody, [], ['top_p', 'top_k', 'frequency_penalty', 'presence_penalty', 'seed']);
  if (value.provider === 'mock') requireThat(Object.keys(value.extraBody).length === 0);
  for (const control of Object.values(value.extraBody))
    requireThat(typeof control === 'number' && Number.isFinite(control));
}

function pricingOf(snapshot: StrictV2Snapshot): void {
  obj(snapshot, ['protocol', 'origin', 'engineRevision', 'pricing', 'run']);
  requireThat(
    snapshot.protocol === 2 &&
      snapshot.origin === 'strict-initial-launch' &&
      snapshot.engineRevision === 'strict-worker-v1',
  );
  obj(snapshot.pricing, ['version', 'inputUsdPerMillion', 'outputUsdPerMillion'], ['policy']);
  requireThat(snapshot.pricing.version === 'token-v1');
  for (const price of [snapshot.pricing.inputUsdPerMillion, snapshot.pricing.outputUsdPerMillion]) {
    money(price);
    requireThat(price <= 1e6);
  }
}

function snapshotOf(snapshot: StrictV2Snapshot): void {
  pricingOf(snapshot);
  const run = snapshot.run;
  obj(run, [
    'version',
    'engineRevision',
    'root',
    'children',
    'procedure',
    'dossier',
    'provider',
    'pricing',
  ]);
  requireThat(
    run.version === 1 &&
      run.engineRevision === snapshot.engineRevision &&
      same(run.pricing, snapshot.pricing),
  );
  configOf(run.root);
  list(run.children);
  requireThat(run.children.length === run.root.n_runs);
  run.children.forEach((child, index) => {
    configOf(child);
    requireThat(same(child, { ...run.root, id: `${run.root.id}-${index + 1}` }));
  });
  procedureOf(run.procedure);
  requireThat(
    run.procedure.id === run.root.procedure_id &&
      run.procedure.version === run.root.procedure_version,
  );
  obj(run.dossier, ['id', 'case_id', 'facts', 'issues', 'timeline', 'finalized']);
  id(run.dossier.id);
  requireThat(run.dossier.case_id === run.root.case_id && run.dossier.finalized === true);
  [run.dossier.facts, run.dossier.issues, run.dossier.timeline].forEach(text);
  providerOf(run.provider);
  if ('policy' in snapshot.pricing) {
    const policy = snapshot.pricing.policy;
    requireThat(verifyStrictV2Pricing(policy) || verifyStrictV2ProxyPricing(policy));
    requireThat(
      policy.provider === run.provider.provider &&
        policy.model === run.provider.model &&
        policy.maxOutputTokens === run.provider.maxTokens &&
        typeof run.root.started_at === 'string' &&
        policy.validFrom === run.root.started_at.slice(0, 10) &&
        (policy.version === 'proxy-estimate-v1' ||
          (policy.inputUsdPerMillion === snapshot.pricing.inputUsdPerMillion &&
            policy.outputUsdPerMillion === snapshot.pricing.outputUsdPerMillion)),
    );
  }
  if (run.provider.provider === 'mock')
    requireThat(
      snapshot.pricing.inputUsdPerMillion === 0 && snapshot.pricing.outputUsdPerMillion === 0,
    );
}

/**
 * Checks an initial snapshot and exact machine-derived checkpoints. This is not provenance,
 * credential binding, launch admission, or permission to start a worker.
 */
export function validateStrictV2Initial(
  snapshot: StrictV2Snapshot,
  checkpoints: ChildCheckpoint[],
): true {
  json({ snapshot, checkpoints });
  noSecretFields(snapshot);
  noSecretFields(checkpoints);
  snapshotOf(snapshot);
  list(checkpoints);
  requireThat(checkpoints.length === snapshot.run.children.length);
  snapshot.run.children.forEach((child, index) => {
    const state = createMachineState(snapshot.run.procedure, child.profile, child.axes);
    state.status = 'running';
    const expected: ChildCheckpoint = {
      version: 1,
      childId: child.id,
      revision: 1,
      machine: save(state, 0),
      openTurn: null,
      terminal: null,
    };
    requireThat(same(checkpoints[index], expected));
  });
  return true;
}
