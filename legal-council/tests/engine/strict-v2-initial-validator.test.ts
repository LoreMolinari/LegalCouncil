import { describe, expect, it } from 'vitest';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { validateStrictV2Initial } from '../../src/engine/strict-v2-initial-validator.js';
import { loadProcedureById } from '../../src/engine/procedure-loader.js';

function fixture() {
  const { db, input } = strictV2InitialFixture();
  db.close();
  const snapshot = structuredClone(input.snapshot);
  snapshot.run.children = [{ ...snapshot.run.root, id: 'root-1' }];
  const state = createMachineState(
    snapshot.run.procedure,
    snapshot.run.root.profile,
    snapshot.run.root.axes,
  );
  state.status = 'running';
  return {
    snapshot,
    checkpoints: [
      {
        version: 1 as const,
        childId: 'root-1',
        revision: 1,
        machine: save(state, 0),
        openTurn: null,
        terminal: null,
      },
    ],
  };
}

describe('strict v2 machine-derived initial validation', () => {
  it.each(['civil_ordinary', 'penal_dibattimento'])(
    'accepts the bundled %s procedure and its outcome',
    (procedureId) => {
      const input = fixture();
      const procedure = loadProcedureById(procedureId);
      expect(procedure).toBeDefined();
      if (!procedure) throw new Error('bundled procedure missing');
      input.snapshot.run.procedure = procedure;
      input.snapshot.run.root.procedure_id = procedure.id;
      input.snapshot.run.root.procedure_version = procedure.version;
      input.snapshot.run.children = [{ ...input.snapshot.run.root, id: 'root-1' }];
      const state = createMachineState(
        procedure,
        input.snapshot.run.root.profile,
        input.snapshot.run.root.axes,
      );
      state.status = 'running';
      input.checkpoints[0].machine = save(state, 0);
      expect(validateStrictV2Initial(input.snapshot, input.checkpoints)).toBe(true);
    },
  );

  it.each([
    ['missing dispositivo branch', { dispositivo: { condanna: ['pena'] } }],
    ['unknown dispositivo branch', { dispositivo: { condanna: [], assoluzione: [], other: [] } }],
    ['non-array dispositivo branch', { dispositivo: { condanna: 'pena', assoluzione: [] } }],
    ['non-string dispositivo entry', { dispositivo: { condanna: [1], assoluzione: [] } }],
    ['missing normalized branch', { normalized: { penal_part: [] } }],
    ['unknown normalized branch', { normalized: { penal_part: [], civil_part: [], other: [] } }],
    ['non-array normalized branch', { normalized: { penal_part: [], civil_part: null } }],
    ['non-string normalized entry', { normalized: { penal_part: [], civil_part: [false] } }],
    ['non-string civil dispositivo', { dispositivo: ['valid', 1] }],
    ['non-string civil normalized outcome', { normalized: [null] }],
    ['unknown outcome field', { extra: [] }],
  ])('rejects %s', (_name, outcome) => {
    const input = fixture();
    Object.assign(input.snapshot.run.procedure.outcome, outcome);
    expect(() => validateStrictV2Initial(input.snapshot, input.checkpoints)).toThrow();
  });

  it('accepts an offline mock provider with matching zero pricing', () => {
    const input = fixture();
    Object.assign(input.snapshot.run.provider, {
      provider: 'mock',
      baseUrl: '',
      credentialScope: '',
      model: 'mock',
      extraBody: {},
    });
    input.snapshot.pricing.inputUsdPerMillion = 0;
    input.snapshot.pricing.outputUsdPerMillion = 0;
    input.snapshot.run.pricing = { ...input.snapshot.pricing };
    expect(validateStrictV2Initial(input.snapshot, input.checkpoints)).toBe(true);
  });

  it.each([
    [
      'endpoint',
      (input: ReturnType<typeof fixture>) => {
        input.snapshot.run.provider.baseUrl = 'https://example.test/v1';
      },
    ],
    [
      'scope',
      (input: ReturnType<typeof fixture>) => {
        input.snapshot.run.provider.credentialScope = 'scope';
      },
    ],
    [
      'model',
      (input: ReturnType<typeof fixture>) => {
        input.snapshot.run.provider.model = 'other';
      },
    ],
    [
      'extra options',
      (input: ReturnType<typeof fixture>) => {
        input.snapshot.run.provider.extraBody = { top_p: 1 };
      },
    ],
    [
      'input price',
      (input: ReturnType<typeof fixture>) => {
        input.snapshot.pricing.inputUsdPerMillion = 1;
        input.snapshot.run.pricing.inputUsdPerMillion = 1;
      },
    ],
    [
      'output price',
      (input: ReturnType<typeof fixture>) => {
        input.snapshot.pricing.outputUsdPerMillion = 1;
        input.snapshot.run.pricing.outputUsdPerMillion = 1;
      },
    ],
    [
      'run price mismatch',
      (input: ReturnType<typeof fixture>) => {
        input.snapshot.run.pricing.outputUsdPerMillion = 1;
      },
    ],
  ])('rejects mock with invalid %s', (_name, mutate) => {
    const input = fixture();
    Object.assign(input.snapshot.run.provider, {
      provider: 'mock',
      baseUrl: '',
      credentialScope: '',
      model: 'mock',
      extraBody: {},
    });
    input.snapshot.pricing.inputUsdPerMillion = 0;
    input.snapshot.pricing.outputUsdPerMillion = 0;
    input.snapshot.run.pricing = { ...input.snapshot.pricing };
    mutate(input);
    expect(() => validateStrictV2Initial(input.snapshot, input.checkpoints)).toThrow();
  });

  it('accepts exact derived checkpoints for multiple children and conditional rounds', () => {
    const input = fixture();
    input.snapshot.run.root.n_runs = 2;
    input.snapshot.run.children = [
      { ...input.snapshot.run.root, id: 'root-1' },
      { ...input.snapshot.run.root, id: 'root-2' },
    ];
    const phase = input.snapshot.run.procedure.phases[0];
    phase.rounds = [
      { t_minus_days: 40, content: 'first' },
      { t_minus_days: 20, content: 'second' },
    ];
    phase.turns.push({ actor: 'a', act: 'question', when: 'judge_role == active' });
    const state = createMachineState(
      input.snapshot.run.procedure,
      input.snapshot.run.root.profile,
      input.snapshot.run.root.axes,
    );
    state.status = 'running';
    input.checkpoints = input.snapshot.run.children.map((child) => ({
      version: 1,
      childId: child.id,
      revision: 1,
      machine: save(state, 0),
      openTurn: null,
      terminal: null,
    }));
    expect(input.checkpoints[0].machine.phaseSummary[0].turnsTotal).toBe(4);
    expect(validateStrictV2Initial(input.snapshot, input.checkpoints)).toBe(true);
  });

  it.each([
    [
      'position',
      (input: ReturnType<typeof fixture>) => {
        input.checkpoints[0].machine.position.turnIndex = 1;
      },
    ],
    [
      'phase count',
      (input: ReturnType<typeof fixture>) => {
        input.checkpoints[0].machine.phaseSummary[0].turnsTotal = 0;
      },
    ],
    [
      'phase status',
      (input: ReturnType<typeof fixture>) => {
        input.checkpoints[0].machine.phaseSummary[0].status = 'completed';
      },
    ],
    [
      'turn results',
      (input: ReturnType<typeof fixture>) => {
        input.checkpoints[0].machine.turnResults = { phase: { plea: 'forged' } };
      },
    ],
    [
      'extra machine field',
      (input: ReturnType<typeof fixture>) => {
        Object.assign(input.checkpoints[0].machine, { hidden: true });
      },
    ],
    [
      'checkpoint child',
      (input: ReturnType<typeof fixture>) => {
        input.checkpoints[0].childId = 'other';
      },
    ],
    [
      'revision',
      (input: ReturnType<typeof fixture>) => {
        input.checkpoints[0].revision = 2;
      },
    ],
    [
      'checkpoint omission',
      (input: ReturnType<typeof fixture>) => {
        input.checkpoints = [];
      },
    ],
    [
      'checkpoint extra field',
      (input: ReturnType<typeof fixture>) => {
        Object.assign(input.checkpoints[0], { extra: true });
      },
    ],
    [
      'non-finite JSON',
      (input: ReturnType<typeof fixture>) => {
        input.checkpoints[0].machine.position.phaseIndex = Number.NaN;
      },
    ],
  ])('rejects altered %s', (_name, mutate) => {
    const input = fixture();
    mutate(input);
    expect(() => validateStrictV2Initial(input.snapshot, input.checkpoints)).toThrow();
  });

  it('rejects checkpoint fields that claim work or settlement before launch', () => {
    const initial = fixture();
    for (const checkpoint of [
      { ...initial.checkpoints[0], openTurn: { actors: [] } },
      { ...initial.checkpoints[0], terminal: { status: 'completed' } },
      { ...initial.checkpoints[0], machine: { ...initial.checkpoints[0].machine, turnsTaken: 1 } },
    ]) {
      expect(() =>
        validateStrictV2Initial(initial.snapshot, [checkpoint] as typeof initial.checkpoints),
      ).toThrow();
    }
  });

  it.each([
    [
      'sparse array',
      (input: ReturnType<typeof fixture>) => {
        input.snapshot.run.procedure.phases[0].turns.length += 1;
      },
    ],
    [
      'accessor',
      (input: ReturnType<typeof fixture>) => {
        Object.defineProperty(input.snapshot.run.dossier, 'facts', {
          enumerable: true,
          get: () => 'facts',
        });
      },
    ],
    [
      'symbol property',
      (input: ReturnType<typeof fixture>) => {
        Object.assign(input.snapshot.run.dossier, { [Symbol('hidden')]: 'value' });
      },
    ],
    [
      'cycle',
      (input: ReturnType<typeof fixture>) => {
        Object.assign(input.snapshot.run.dossier, { cycle: input.snapshot });
      },
    ],
    [
      'negative zero',
      (input: ReturnType<typeof fixture>) => {
        input.snapshot.pricing.inputUsdPerMillion = -0;
      },
    ],
  ])('rejects non-canonical input with %s', (_name, mutate) => {
    const input = fixture();
    mutate(input);
    expect(() => validateStrictV2Initial(input.snapshot, input.checkpoints)).toThrow();
  });

  it.each([
    [
      'root version',
      (input: ReturnType<typeof fixture>) => {
        Object.assign(input.snapshot, { engineRevision: 'future' });
      },
    ],
    [
      'mismatched pricing',
      (input: ReturnType<typeof fixture>) => {
        input.snapshot.run.pricing = { ...input.snapshot.run.pricing, inputUsdPerMillion: 9 };
      },
    ],
    [
      'negative pricing',
      (input: ReturnType<typeof fixture>) => {
        input.snapshot.pricing.inputUsdPerMillion = -1;
      },
    ],
    [
      'extra snapshot property',
      (input: ReturnType<typeof fixture>) => {
        Object.assign(input.snapshot, { unknown: true });
      },
    ],
    [
      'child configuration drift',
      (input: ReturnType<typeof fixture>) => {
        input.snapshot.run.children[0].cost_cap_usd = 1;
      },
    ],
    [
      'unknown provider option',
      (input: ReturnType<typeof fixture>) => {
        input.snapshot.run.provider.extraBody = { headers: { authorization: 'secret' } };
      },
    ],
    [
      'unsafe provider URL',
      (input: ReturnType<typeof fixture>) => {
        input.snapshot.run.provider.baseUrl = 'https://example.test/v1?token=secret';
      },
    ],
    [
      'real provider empty endpoint',
      (input: ReturnType<typeof fixture>) => {
        input.snapshot.run.provider.baseUrl = '';
      },
    ],
    [
      'real provider empty scope',
      (input: ReturnType<typeof fixture>) => {
        input.snapshot.run.provider.credentialScope = '';
      },
    ],
    [
      'unknown condition',
      (input: ReturnType<typeof fixture>) => {
        input.snapshot.run.procedure.phases[0].turns[0].when = 'garbage';
      },
    ],
    [
      'injected condition',
      (input: ReturnType<typeof fixture>) => {
        input.snapshot.run.procedure.phases[0].turns[0].when = 'judge_role == active || true';
      },
    ],
    [
      'unknown actor',
      (input: ReturnType<typeof fixture>) => {
        input.snapshot.run.procedure.phases[0].turns[0].actor = 'missing';
      },
    ],
    [
      'prototype actor',
      (input: ReturnType<typeof fixture>) => {
        input.snapshot.run.procedure.phases[0].turns[0].actor = '__proto__';
      },
    ],
    [
      'unfinalized dossier',
      (input: ReturnType<typeof fixture>) => {
        input.snapshot.run.dossier.finalized = false;
      },
    ],
  ])('rejects invalid %s', (_name, mutate) => {
    const input = fixture();
    mutate(input);
    expect(() => validateStrictV2Initial(input.snapshot, input.checkpoints)).toThrow();
  });
});
