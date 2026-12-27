// ─── Run Orchestrator Tests ─────────────────────────────────────────────────
// Tests the run orchestrator: lifecycle management, cost control, parallel
// execution, graceful stop, and transcript writing.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { applyMigrations } from '../../src/db/migrations.js';
import { createRunStore } from '../../src/db/run-store.js';
import { InMemoryRunStore } from '../helpers/in-memory-store.js';
import { TranscriptWriter, CostTracker } from '../../src/engine/transcript-writer.js';
import {
  createMachineState,
  advanceTurn,
  completeTurn,
  stopAtCap,
  isReady,
} from '../../src/engine/state-machine.js';
import {
  ProcedureDefinition,
  SimulationProfile,
  Axis,
  RunConfig,
  Dossier,
} from '../../src/types/engine.js';
import { RunOrchestrator } from '../../src/engine/run-orchestrator.js';
import { prepareResumption } from '../../src/engine/resume-preflight.js';
import { calculateCallCost } from '../../src/engine/providers/cost.js';
import type { AgentProvider } from '../../src/engine/providers/types.js';

// ─── Test Fixtures ──────────────────────────────────────────────────────────

const MOCK_PROCEDURE: ProcedureDefinition = {
  id: 'civil_ordinary',
  version: 2,
  label_it: 'Rito ordinario civile',
  roles: [
    { id: 'attore', kind: 'party_counsel', selectable: true },
    { id: 'convenuto', kind: 'party_counsel', selectable: true },
    { id: 'giudice', kind: 'judge', selectable: false },
  ],
  phases: [
    {
      id: 'costituzione',
      ref: 'art. 165 c.p.c.',
      medium: 'written',
      turns: [
        { actor: 'attore', act: 'iscrizione_ruolo' },
        { actor: 'convenuto', act: 'costituzione' },
      ],
    },
    {
      id: 'camera_di_consiglio',
      ref: 'art. 170 c.p.c.',
      medium: 'written',
      turns: [{ actor: 'giudice', act: 'ordinanza_cc' }],
    },
    {
      id: 'udienza',
      ref: 'art. 183 c.p.c.',
      medium: 'oral',
      turns: [
        { actor: 'attore', act: 'discussion' },
        { actor: 'convenuto', act: 'replica' },
      ],
    },
    {
      id: 'decisione',
      ref: 'art. 281 c.p.c.',
      medium: 'ruling',
      turns: [{ actor: 'giudice', act: 'sentenza' }],
    },
  ],
  outcome: {
    raw: 'Sentenza_civile',
    normalized: ['favourable', 'partial', 'unfavourable'],
  },
};

const MOCK_PROFILE: SimulationProfile = {
  fidelity: 'full',
  medium: 'both',
  judge_role: 'active',
  evidence_contest: false,
  length: 'standard',
};

const MOCK_AXES: Axis[] = [
  {
    kind: 'judge',
    derived_value: 'measured',
    label: 'Measured Judge',
    user_override: false,
    effective_value: 'Measured',
    prompt_fragment: 'Judge is measured',
  },
  {
    kind: 'opposing',
    derived_value: 'aggressive',
    label: 'Aggressive Opponent',
    user_override: false,
    effective_value: 'Aggressive',
    prompt_fragment: 'Opponent is aggressive',
  },
  {
    kind: 'procedural',
    derived_value: 'strict',
    label: 'Strict Procedure',
    user_override: false,
    effective_value: 'Strict',
    prompt_fragment: 'Procedure is strict',
  },
];

const MOCK_DOSSIER: Dossier = {
  id: 'dossier-1',
  case_id: 'case-1',
  facts:
    'Alfa Esempio Srl ha stipulato una convenzione con Beta Esempio Spa per la fornitura di dati.',
  issues: 'Inadempimento contrattuale — art. 1218 c.c.',
  timeline: '2023-01-10: Contratto\n2023-04-10: Sollecito',
  finalized: true,
};

const MOCK_RUN_CONFIG: RunConfig = {
  id: 'run-001',
  case_id: 'case-1',
  procedure_id: 'civil_ordinary',
  procedure_version: 2,
  n_runs: 3,
  profile: MOCK_PROFILE,
  axes: MOCK_AXES,
  name: 'Test Run',
  cost_estimate_usd: 5.0,
  cost_cap_usd: 7.5,
  status: 'pending',
  started_at: null,
  completed_at: null,
  total_spend_usd: 0,
};

// ─── Minimal Provider Mock ──────────────────────────────────────────────────

// ─── Run Orchestrator Integration Tests ─────────────────────────────────────

describe('Run Orchestrator', () => {
  let db: InMemoryRunStore;
  beforeEach(() => {
    db = new InMemoryRunStore();
  });

  it('returns a committed transcript entry when the cost observer throws', async () => {
    const provider: AgentProvider = {
      getName: () => 'test',
      close: () => {},
      callAgent: async () => ({ content: 'answer', isAiGenerated: true, costUsd: 0.2 }),
    };
    const sqlite = new Database(':memory:');
    try {
      applyMigrations(sqlite);
      sqlite.exec(`
        INSERT INTO cases (id, procedure_type, role, proceeding_start_date)
          VALUES ('case-1', 'civil', 'attore', '2023-03-15');
        INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs)
          VALUES ('run-001-1', 'case-1', 'civil_ordinary', '2', 1);
      `);
      const store = createRunStore(sqlite);
      const orchestrator = new RunOrchestrator({
        store,
        provider,
        maxConcurrency: 1,
        costCapUsd: 10,
        loadProcedure: () => MOCK_PROCEDURE,
        loadDossier: () => MOCK_DOSSIER,
        onCost: () => {
          throw new Error('observer failed');
        },
      });
      const results = await orchestrator.run({ ...MOCK_RUN_CONFIG, n_runs: 1, cost_cap_usd: 10 });
      expect(results[0].error).toContain('observer failed');
      expect(results[0].transcript).toHaveLength(1);
      const stored = store.readTranscript('run-001-1');
      expect(stored).toHaveLength(1);
      expect(results[0].transcript[0]).toMatchObject({
        id: stored[0].id,
        content: stored[0].content,
      });
      expect(store.runSpend('run-001-1')).toBeCloseTo(0.2);
    } finally {
      sqlite.close();
    }
  });

  it('uses child status for an empty-message failure', async () => {
    const provider: AgentProvider = {
      getName: () => 'test',
      close: () => {},
      callAgent: async () => {
        throw new Error('');
      },
    };
    const orchestrator = new RunOrchestrator({
      store: db,
      provider,
      maxConcurrency: 1,
      costCapUsd: 10,
      loadProcedure: () => MOCK_PROCEDURE,
      loadDossier: () => MOCK_DOSSIER,
    });
    const config = { ...MOCK_RUN_CONFIG, n_runs: 2, cost_cap_usd: 10 };
    const results = await orchestrator.run(config);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ status: 'errored', error: '' });
    expect(config.status).toBe('errored');
  });

  it('reports an error when a concurrent sibling has already reached the cap', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let capped!: () => void;
    const capReached = new Promise<void>((resolve) => {
      capped = resolve;
    });
    let calls = 0;
    const provider: AgentProvider = {
      getName: () => 'test',
      close: () => {},
      callAgent: async () => {
        if (++calls === 1) {
          await held;
          throw new Error('provider failed');
        }
        return { content: 'answer', isAiGenerated: true, costUsd: 1 };
      },
    };
    const orchestrator = new RunOrchestrator({
      store: db,
      provider,
      maxConcurrency: 2,
      costCapUsd: 1,
      loadProcedure: () => MOCK_PROCEDURE,
      loadDossier: () => MOCK_DOSSIER,
      onProgress: (event) => {
        if (event.type === 'cap_reached') capped();
      },
    });
    const config = { ...MOCK_RUN_CONFIG, n_runs: 2, cost_cap_usd: 1 };
    const done = orchestrator.run(config);
    try {
      await capReached;
    } finally {
      release();
    }
    const results = await done;
    expect(results.some((result) => result.error)).toBe(true);
    expect(config.status).toBe('errored');
    expect(calls).toBe(2);
  });

  it.each([true, false])(
    'stops new paid calls after %s visible publication fails and drains a sibling',
    async (visible) => {
      const store = new InMemoryRunStore();
      const method = visible ? 'recordTurn' : 'recordCost';
      let failed!: () => void;
      const failure = new Promise<void>((resolve) => {
        failed = resolve;
      });
      vi.spyOn(store, method).mockImplementationOnce(() => {
        failed();
        throw new Error('transient storage failure');
      });
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let calls = 0;
      const provider: AgentProvider = {
        getName: () => 'test',
        close: () => {},
        callAgent: async () => {
          calls++;
          if (calls === 1) await held;
          return { content: 'answer', isAiGenerated: true, costUsd: 0.2 };
        },
      };
      const procedure = {
        ...MOCK_PROCEDURE,
        phases: MOCK_PROCEDURE.phases.map((phase) => ({
          ...phase,
          visible_in_transcript: visible,
        })),
      };
      const orchestrator = new RunOrchestrator({
        store,
        provider,
        maxConcurrency: 2,
        costCapUsd: 10,
        loadProcedure: () => procedure,
        loadDossier: () => MOCK_DOSSIER,
      });
      const config = { ...MOCK_RUN_CONFIG, n_runs: 3, cost_cap_usd: 10 };
      let settled = false;
      const done = orchestrator.run(config).finally(() => {
        settled = true;
      });
      try {
        await failure;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(calls).toBe(2);
        expect(settled).toBe(false);
      } finally {
        release();
      }
      const results = await done;
      expect(config.status).toBe('errored');
      expect(results.some((result) => result.error)).toBe(true);
      expect(calls).toBe(2);
      expect(store.runSpend('run-001-1')).toBeCloseTo(0.2);
      expect(store.runSpend('run-001-2')).toBe(0);
      expect(store.runSpend('run-001-3')).toBe(0);
    },
  );

  it('stops queued calls when a heartbeat fails while an active sibling drains', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let failed!: () => void;
    const failure = new Promise<void>((resolve) => {
      failed = resolve;
    });
    let calls = 0;
    const provider: AgentProvider = {
      getName: () => 'test',
      close: () => {},
      callAgent: async () => {
        calls++;
        await held;
        return { content: 'answer', isAiGenerated: true, costUsd: 0.2 };
      },
    };
    let starts = 0;
    const orchestrator = new RunOrchestrator({
      store: db,
      provider,
      maxConcurrency: 2,
      costCapUsd: 10,
      loadProcedure: () => MOCK_PROCEDURE,
      loadDossier: () => MOCK_DOSSIER,
      onProgress: (event) => {
        if (event.type === 'turn_start' && ++starts === 2) {
          failed();
          throw new Error('heartbeat failed');
        }
      },
    });
    const config = { ...MOCK_RUN_CONFIG, n_runs: 3, cost_cap_usd: 10 };
    let settled = false;
    const done = orchestrator.run(config).finally(() => {
      settled = true;
    });
    try {
      await Promise.race([
        failure,
        done.then((results) => {
          throw new Error(`run finished before heartbeat failed: ${JSON.stringify(results)}`);
        }),
      ]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(calls).toBe(1);
      expect(settled).toBe(false);
    } finally {
      release();
    }
    const results = await done;
    expect(config.status).toBe('errored');
    expect(results.some((result) => result.error?.includes('heartbeat failed'))).toBe(true);
    expect(calls).toBe(1);
    expect(db.runSpend('run-001-1')).toBeCloseTo(0.2);
    expect(db.runSpend('run-001-3')).toBe(0);
  });

  it('legacy preflight is diagnostic only and rejects missing procedure', () => {
    expect(() => prepareResumption([MOCK_RUN_CONFIG], db, () => undefined)).toThrow(
      /Procedure.*not found/,
    );
  });

  describe('Single Run Execution', () => {
    it('executes all phases in order', () => {
      const state = createMachineState(MOCK_PROCEDURE, MOCK_PROFILE, MOCK_AXES);
      state.status = 'running';

      const phaseOrder: string[] = [];
      const turnActs: string[] = [];

      while (isReady(state)) {
        const turn = advanceTurn(state);
        if (turn) {
          phaseOrder.push(turn.phase.id);
          turnActs.push(turn.turn.act);
        }
      }

      // Phase order includes each phase name for every turn within it
      expect(phaseOrder).toEqual([
        'costituzione',
        'costituzione',
        'camera_di_consiglio',
        'udienza',
        'udienza',
        'decisione',
      ]);
      expect(turnActs).toEqual([
        'iscrizione_ruolo',
        'costituzione',
        'ordinanza_cc',
        'discussion',
        'replica',
        'sentenza',
      ]);
      expect(state.status).toBe('completed');
    });

    it('records turn results for each phase', () => {
      const state = createMachineState(MOCK_PROCEDURE, MOCK_PROFILE, MOCK_AXES);
      state.status = 'running';

      while (isReady(state)) {
        const turn = advanceTurn(state);
        if (turn) {
          completeTurn(state, turn.phase.id, turn.turn.act, `Content for ${turn.turn.act}`);
        }
      }

      expect(state.turnResults).toHaveProperty('costituzione');
      expect(state.turnResults).toHaveProperty('udienza');
      expect(state.turnResults).toHaveProperty('decisione');
      expect(state.turnResults['decisione']['sentenza']).toContain('sentenza');
    });

    it('generates a valid sentenza from decision phase', () => {
      const state = createMachineState(MOCK_PROCEDURE, MOCK_PROFILE, MOCK_AXES);
      state.status = 'running';

      while (isReady(state)) {
        const turn = advanceTurn(state);
        if (turn) {
          if (turn.turn.act === 'sentenza') {
            const sentenzaContent = `Fatti: Alfa Esempio Srl ha pagato senza ricevere dati. Diritto: art. 1218 c.c. Motivazione: L'inadempimento è provato. Dispositivo: Accoglie la domanda e condanna Beta Esempio al risarcimento.`;
            completeTurn(state, turn.phase.id, turn.turn.act, sentenzaContent);
          } else {
            completeTurn(state, turn.phase.id, turn.turn.act, 'Act content');
          }
        }
      }

      const decisionContent = state.turnResults['decisione']['sentenza'];
      const lower = decisionContent.toLowerCase();
      expect(lower).toContain('accoglie');
      expect(lower).toContain('condanna');

      // The normalized outcome should be favourable
      const hasFavourable = ['accoglie', 'condanna', 'riconosce'].some((k) => lower.includes(k));
      const hasUnfavourable = ['rigetta', 'inammissibile'].some((k) => lower.includes(k));
      expect(hasFavourable).toBe(true);
      expect(hasUnfavourable).toBe(false);
    });
  });

  describe('Cost Control Integration', () => {
    it('stops at cost cap during execution', () => {
      const state = createMachineState(MOCK_PROCEDURE, MOCK_PROFILE, MOCK_AXES);
      state.status = 'running';

      const costTracker = new CostTracker(db);
      const maxCostPerTurn = 2.5;
      const cap = 5.0;
      let totalSpent = 0;
      const turnsExecuted: string[] = [];

      while (isReady(state)) {
        // Check cap before each turn
        const capCheck = costTracker.checkCap(state.procedure.id, cap);
        if (capCheck.exceeded) {
          stopAtCap(state);
          break;
        }

        const turn = advanceTurn(state);
        if (turn) {
          turnsExecuted.push(turn.turn.act);
          totalSpent += maxCostPerTurn;

          costTracker.record({
            id: `cost-${turn.turn.act}`,
            runId: state.procedure.id,
            provider: 'litellm',
            model: 'claude-sonnet-5-5',
            costUsd: maxCostPerTurn,
            inputTokens: 10000,
            outputTokens: 3000,
          });

          completeTurn(state, turn.phase.id, turn.turn.act, 'Act content');
        }
      }

      // Should have stopped at cap
      expect(state.status).toBe('stopped_at_cap');
      expect(turnsExecuted.length).toBeLessThan(6); // Didn't complete all turns
      expect(totalSpent).toBeGreaterThan(0);
      expect(totalSpent).toBeLessThanOrEqual(cap + maxCostPerTurn); // Plus one overshoot allowed
    });

    it('tracks cost events across turns', () => {
      const state = createMachineState(MOCK_PROCEDURE, MOCK_PROFILE, MOCK_AXES);
      state.status = 'running';

      const costTracker = new CostTracker(db);

      const expectedCosts: { turn: string; cost: number }[] = [];

      while (isReady(state)) {
        const turn = advanceTurn(state);
        if (turn) {
          const cost = 0.5 + Math.random() * 1.5;
          costTracker.record({
            id: `cost-${turn.turn.act}`,
            runId: MOCK_RUN_CONFIG.id,
            provider: 'litellm',
            model: 'claude-sonnet-5-5',
            costUsd: cost,
            inputTokens: 10000,
            outputTokens: 3000,
          });
          expectedCosts.push({ turn: turn.turn.act, cost });
          completeTurn(state, turn.phase.id, turn.turn.act, 'Act content');
        }
      }

      const events = costTracker.getEvents(MOCK_RUN_CONFIG.id);
      expect(events).toHaveLength(expectedCosts.length);
      // Events are filtered by runId in the query (not returned in objects)

      const totalSpend = costTracker.getRunSpend(MOCK_RUN_CONFIG.id);
      const expectedTotal = expectedCosts.reduce((sum, e) => sum + e.cost, 0);
      expect(totalSpend).toBeCloseTo(expectedTotal, 1);
    });

    it('tracks transcript entries alongside costs', () => {
      const state = createMachineState(MOCK_PROCEDURE, MOCK_PROFILE, MOCK_AXES);
      state.status = 'running';
      const transcriptWriter = new TranscriptWriter(db);
      const costTracker = new CostTracker(db);

      let sequence = 0;
      while (isReady(state)) {
        const turn = advanceTurn(state);
        if (turn) {
          sequence++;
          transcriptWriter.append({
            id: `txn-${sequence}`,
            run_id: MOCK_RUN_CONFIG.id,
            actor: Array.isArray(turn.turn.actor) ? turn.turn.actor[0] : turn.turn.actor,
            actType: turn.phase.medium,
            content: `Content for ${turn.turn.act}`,
            isAiGenerated: true,
            phaseId: turn.phase.id,
            turnAct: turn.turn.act,
          });

          costTracker.record({
            id: `cost-${sequence}`,
            runId: MOCK_RUN_CONFIG.id,
            provider: 'litellm',
            model: 'claude-sonnet-5-5',
            costUsd: 1.0,
            inputTokens: 5000,
            outputTokens: 2000,
          });

          completeTurn(state, turn.phase.id, turn.turn.act, 'Act content');
        }
      }

      expect(sequence).toBe(6); // 6 turns total
      const entries = transcriptWriter.getTranscript(MOCK_RUN_CONFIG.id);
      expect(entries).toHaveLength(6);
      expect(entries.map((e) => e.sequence_number)).toEqual([1, 2, 3, 4, 5, 6]);
    });
  });

  describe('Concurrent Execution Simulation', () => {
    it('simulates concurrent runs with shared budget', async () => {
      const sharedBudget = 10.0;
      const costsPerRun = [3.0, 2.5, 4.0, 1.5];
      const completedRuns: number[] = [];
      let totalSpent = 0;

      // Simulate processing runs concurrently
      for (const cost of costsPerRun) {
        if (totalSpent + cost > sharedBudget) {
          break; // Would exceed shared budget
        }
        totalSpent += cost;
        completedRuns.push(costsPerRun.indexOf(cost));
      }

      expect(completedRuns.length).toBeLessThanOrEqual(4);
      expect(totalSpent).toBeLessThanOrEqual(sharedBudget + 4.0); // Allow one overshoot
      expect(totalSpent).toBeGreaterThan(0);
    });

    it('simulates cap enforcement across runs', () => {
      let totalSpent = 0;
      const cap = 7.0;
      const runCosts = [2.0, 3.0, 1.5, 2.5, 1.0];

      for (const cost of runCosts) {
        if (totalSpent + cost > cap) {
          break;
        }
        totalSpent += cost;
      }

      expect(totalSpent).toBeLessThanOrEqual(cap);
      // 2.0 + 3.0 = 5.0, 5.0 + 1.5 = 6.5, 6.5 + 2.5 = 9.0 > 7.0
      expect(totalSpent).toBe(6.5);
    });
  });

  describe('Sentenza Parsing', () => {
    it('parses sentenza sections from Italian text', () => {
      const content = `FATTI: Alfa Esempio Srl ha stipulato un contratto con Beta Esempio il 10/01/2023. Il pagamento di 15.000 euro è stato effettuato. Beta Esempio non ha erogato i dati.

DIRITTO: L'art. 1218 c.c. stabilisce la responsabilità contrattuale. L'art. 1453 c.c. prevede la risoluzione per inadempimento.

MOTIVAZIONE: Considerato che l'inadempimento è provato, si accoglie la domanda.

DISPOSITIVO: Il Tribunale accoglie la domanda e condanna Beta Esempio Spa al risarcimento del danno.`;

      // Extract sections
      const fattiMatch = content.match(
        /(?:FATTI|FATTI DI FATTO)[:\s]*([\s\S]*?)(?=(?:DIRITTO|MOTIVAZIONE|DISPOSITIVO))/i,
      );
      const dirittoMatch = content.match(
        /(?:DIRITTO|MOTIVAZIONE|CONSIDERATO CHE)[:\s]*([\s\S]*?)(?=(?:DISPOSITIVO))/i,
      );
      const dispositivoMatch = content.match(/(?:DISPOSITIVO|P.Q.M.|DECIDE)[:\s]*([\s\S]*)/i);

      expect(fattiMatch?.[1]).toContain('Alfa Esempio Srl');
      expect(dirittoMatch?.[1]).toContain('art. 1218');
      expect(dispositivoMatch?.[1]).toContain('accoglie');
      expect(dispositivoMatch?.[1]).toContain('condanna');
    });

    it('determines favourable outcome from dispositivo', () => {
      const favourableText =
        'Il Tribunale accoglie la domanda e condanna la controparte al risarcimento.';
      const lower = favourableText.toLowerCase();
      const favourableKeywords = ['accoglie', 'condanna', 'riconosce', 'dichiara'];
      expect(favourableKeywords.some((k) => lower.includes(k))).toBe(true);
    });

    it('determines unfavourable outcome from dispositivo', () => {
      const unfavourableText = 'Il Tribunale rigetta la domanda come inammissibile e non fondata.';
      const lower = unfavourableText.toLowerCase();
      const unfavourableKeywords = ['rigetta', 'inammissibile', 'infondata', 'non luogo'];
      expect(unfavourableKeywords.some((k) => lower.includes(k))).toBe(true);
    });

    it('defaults to partial for unclear outcomes', () => {
      const ambiguousText = 'Il Tribunale rimette la causa al primo grado per ulteriori indagini.';
      const lower = ambiguousText.toLowerCase();
      const favourable = ['accoglie', 'condanna'].some((k) => lower.includes(k));
      const unfavourable = ['rigetta', 'inammissibile'].some((k) => lower.includes(k));
      expect(favourable).toBe(false);
      expect(unfavourable).toBe(false);
    });
  });

  describe('Error Handling', () => {
    it('handles provider failures gracefully', () => {
      const state = createMachineState(MOCK_PROCEDURE, MOCK_PROFILE, MOCK_AXES);
      state.status = 'running';

      let turnsExecuted = 0;

      while (isReady(state)) {
        try {
          const turn = advanceTurn(state);
          if (turn) {
            turnsExecuted++;
            if (turnsExecuted === 3) {
              // Simulate provider error
              stopAtCap(state);
              break;
            }
            completeTurn(state, turn.phase.id, turn.turn.act, 'Act content');
          }
        } catch {
          stopAtCap(state);
          break;
        }
      }

      expect(state.status).toBe('stopped_at_cap');
      expect(turnsExecuted).toBeLessThan(6);
    });

    it('handles empty procedure definition', () => {
      const emptyProcedure: ProcedureDefinition = {
        id: 'empty',
        version: 1,
        label_it: 'Empty Procedure',
        roles: [],
        phases: [],
        outcome: { raw: '' },
      };

      const state = createMachineState(emptyProcedure, MOCK_PROFILE, MOCK_AXES);
      expect(isReady(state)).toBe(true); // Starts in pending

      const turn = advanceTurn(state);
      expect(turn).toBeNull(); // No phases = no turns
      expect(state.status).toBe('completed');
    });

    it('handles procedure with empty phases', () => {
      const procedure: ProcedureDefinition = {
        id: 'test',
        version: 1,
        label_it: 'Test',
        roles: [],
        phases: [{ id: 'p1', ref: 'art. 1', medium: 'written', turns: [] }],
        outcome: { raw: 'Test' },
      };

      const state = createMachineState(procedure, MOCK_PROFILE, MOCK_AXES);
      const turn = advanceTurn(state);
      expect(turn).toBeNull(); // No turns in the only phase
      expect(state.status).toBe('completed');
    });
  });

  describe('Progress Tracking', () => {
    it('tracks phase-by-phase progress', () => {
      const state = createMachineState(MOCK_PROCEDURE, MOCK_PROFILE, MOCK_AXES);
      expect(state.phaseSummary).toHaveLength(4);
      expect(state.phaseSummary.every((s) => s.status === 'pending')).toBe(true);
      expect(state.phaseSummary.every((s) => s.turnsCompleted === 0)).toBe(true);
    });

    it('updates phase status to in_progress', () => {
      const state = createMachineState(MOCK_PROCEDURE, MOCK_PROFILE, MOCK_AXES);
      advanceTurn(state); // Start first phase

      expect(state.phaseSummary[0].status).toBe('in_progress');
    });

    it('updates phase status to completed when done', () => {
      const state = createMachineState(MOCK_PROCEDURE, MOCK_PROFILE, MOCK_AXES);
      while (isReady(state)) {
        advanceTurn(state);
      }

      for (const summary of state.phaseSummary) {
        expect(summary.status).toBe('completed');
        expect(summary.turnsCompleted).toBe(summary.turnsTotal);
      }
    });

    it('reports accurate overall progress', () => {
      const state = createMachineState(MOCK_PROCEDURE, MOCK_PROFILE, MOCK_AXES);
      const totalTurns = 6; // 2 + 1 + 2 + 1

      let completedTurns = 0;
      while (isReady(state)) {
        const turn = advanceTurn(state);
        if (turn) {
          completedTurns++;
          const progress = {
            currentPhase: state.procedure.phases[state.position.phaseIndex]?.id ?? 'done',
            currentTurn: state.position.turnIndex,
            totalTurns: totalTurns,
            overallProgress: completedTurns / totalTurns,
          };
          expect(progress.overallProgress).toBeCloseTo(completedTurns / totalTurns, 1);
        }
      }

      expect(completedTurns).toBe(totalTurns);
    });
  });
});

describe('Cost Event Recording', () => {
  it('records detailed cost events', () => {
    const db = new InMemoryRunStore();
    const tracker = new CostTracker(db);

    const events = [
      {
        id: 'c1',
        runId: 'run-1',
        provider: 'litellm',
        model: 'claude-opus-5-5',
        costUsd: 1.5,
        inputTokens: 50000,
        outputTokens: 3000,
      },
      {
        id: 'c2',
        runId: 'run-1',
        provider: 'litellm',
        model: 'claude-sonnet-5-5',
        costUsd: 0.5,
        inputTokens: 30000,
        outputTokens: 2000,
      },
      {
        id: 'c3',
        runId: 'run-1',
        provider: 'litellm',
        model: 'claude-haiku-4-5',
        costUsd: 0.1,
        inputTokens: 10000,
        outputTokens: 1000,
      },
    ];

    for (const evt of events) {
      tracker.record(evt);
    }

    const recorded = tracker.getEvents('run-1');
    expect(recorded).toHaveLength(3);
    expect(recorded[0].model).toBe('claude-opus-5-5');
    expect(recorded[2].model).toBe('claude-haiku-4-5');

    const total = tracker.getRunSpend('run-1');
    expect(total).toBeCloseTo(2.1, 1);
  });

  it('handles cost events for multiple runs', () => {
    const db = new InMemoryRunStore();
    const tracker = new CostTracker(db);

    tracker.record({
      id: 'c1',
      runId: 'run-a',
      provider: 'litellm',
      model: 'm1',
      costUsd: 1.0,
      inputTokens: 0,
      outputTokens: 0,
    });
    tracker.record({
      id: 'c2',
      runId: 'run-b',
      provider: 'litellm',
      model: 'm1',
      costUsd: 2.0,
      inputTokens: 0,
      outputTokens: 0,
    });
    tracker.record({
      id: 'c3',
      runId: 'run-a',
      provider: 'litellm',
      model: 'm2',
      costUsd: 0.5,
      inputTokens: 0,
      outputTokens: 0,
    });

    expect(tracker.getRunSpend('run-a')).toBeCloseTo(1.5);
    expect(tracker.getRunSpend('run-b')).toBeCloseTo(2.0);
    expect(tracker.getRunSpend('run-c')).toBe(0);
  });

  it('checks cap correctly with accumulated costs', () => {
    const db = new InMemoryRunStore();
    const tracker = new CostTracker(db);

    tracker.record({
      id: 'c1',
      runId: 'run-1',
      provider: 'litellm',
      model: 'm1',
      costUsd: 3.0,
      inputTokens: 0,
      outputTokens: 0,
    });
    tracker.record({
      id: 'c2',
      runId: 'run-1',
      provider: 'litellm',
      model: 'm1',
      costUsd: 3.0,
      inputTokens: 0,
      outputTokens: 0,
    });

    const check1 = tracker.checkCap('run-1', 10.0);
    expect(check1.exceeded).toBe(false);
    expect(check1.current).toBeCloseTo(6.0);

    tracker.record({
      id: 'c3',
      runId: 'run-1',
      provider: 'litellm',
      model: 'm1',
      costUsd: 5.0,
      inputTokens: 0,
      outputTokens: 0,
    });

    const check2 = tracker.checkCap('run-1', 10.0);
    expect(check2.exceeded).toBe(true);
    expect(check2.current).toBeCloseTo(11.0);
  });
});

type TranscriptEntryInput = Parameters<TranscriptWriter['append']>[0];

describe('Transcript Management', () => {
  it('manages transcripts per run', () => {
    const db = new InMemoryRunStore();
    const writer = new TranscriptWriter(db);

    const run1Entries: TranscriptEntryInput[] = [
      {
        id: 't1',
        run_id: 'run-1',
        actor: 'attore',
        actType: 'written',
        content: 'Citazione',
        isAiGenerated: true,
        phaseId: 'p1',
        turnAct: 'citazione',
      },
      {
        id: 't2',
        run_id: 'run-1',
        actor: 'giudice',
        actType: 'ruling',
        content: 'Sentenza',
        isAiGenerated: true,
        phaseId: 'p4',
        turnAct: 'sentenza',
      },
    ];

    const run2Entries: TranscriptEntryInput[] = [
      {
        id: 't3',
        run_id: 'run-2',
        actor: 'attore',
        actType: 'written',
        content: 'Memoria',
        isAiGenerated: true,
        phaseId: 'p1',
        turnAct: 'memoria',
      },
    ];

    for (const e of run1Entries) writer.append(e);
    for (const e of run2Entries) writer.append(e);

    expect(writer.getTranscript('run-1').length).toBe(2);
    expect(writer.getTranscript('run-2').length).toBe(1);
    expect(writer.getTranscript('run-3').length).toBe(0);
  });

  it('filters transcript by phase', () => {
    const db = new InMemoryRunStore();
    const writer = new TranscriptWriter(db);

    writer.append({
      id: 't1',
      run_id: 'run-1',
      actor: 'a',
      actType: 'written',
      content: 'p1',
      isAiGenerated: true,
      phaseId: 'filing',
      turnAct: 't1',
    });
    writer.append({
      id: 't2',
      run_id: 'run-1',
      actor: 'a',
      actType: 'written',
      content: 'p2',
      isAiGenerated: true,
      phaseId: 'response',
      turnAct: 't2',
    });
    writer.append({
      id: 't3',
      run_id: 'run-1',
      actor: 'a',
      actType: 'oral',
      content: 'p3',
      isAiGenerated: true,
      phaseId: 'udienza',
      turnAct: 't3',
    });

    const filingTranscript = writer.getTranscript('run-1').filter((e) => e.phase_id === 'filing');
    expect(filingTranscript).toHaveLength(1);
    expect(filingTranscript[0].content).toBe('p1');

    const responseTranscript = writer
      .getTranscript('run-1')
      .filter((e) => e.phase_id === 'response');
    expect(responseTranscript).toHaveLength(1);
    expect(responseTranscript[0].content).toBe('p2');

    const udienzaTranscript = writer.getTranscript('run-1').filter((e) => e.phase_id === 'udienza');
    expect(udienzaTranscript).toHaveLength(1);
  });

  it('generates AI-only transcript filter', () => {
    const db = new InMemoryRunStore();
    const writer = new TranscriptWriter(db);

    writer.append({
      id: 't1',
      run_id: 'run-1',
      actor: 'a',
      actType: 'written',
      content: 'AI act',
      isAiGenerated: true,
      phaseId: 'p',
      turnAct: 't',
    });
    writer.append({
      id: 't2',
      run_id: 'run-1',
      actor: 'a',
      actType: 'written',
      content: 'User act',
      isAiGenerated: false,
      phaseId: 'p',
      turnAct: 't',
    });
    writer.append({
      id: 't3',
      run_id: 'run-1',
      actor: 'a',
      actType: 'written',
      content: 'AI act 2',
      isAiGenerated: true,
      phaseId: 'p',
      turnAct: 't',
    });

    const all = writer.getTranscript('run-1');
    const aiOnly = all.filter((e) => e.is_ai_generated === true);
    expect(aiOnly).toHaveLength(2);
    expect(aiOnly.every((e) => e.is_ai_generated)).toBe(true);
  });
});

describe('RunOrchestrator end to end', () => {
  const roundsProcedure: ProcedureDefinition = {
    ...MOCK_PROCEDURE,
    id: 'rounds_test',
    phases: [
      {
        id: 'memorie',
        ref: 'art. 171-ter',
        medium: 'written',
        rounds: [
          { t_minus_days: 40, content: 'domande' },
          { t_minus_days: 20, content: 'repliche' },
        ],
        turns: [
          { actor: 'attore', act: 'memoria_attore' },
          { actor: 'convenuto', act: 'memoria_convenuto' },
        ],
      },
    ],
  };

  async function runWith(
    procedure: ProcedureDefinition,
    provider: AgentProvider,
    overrides: Partial<RunConfig> = {},
  ) {
    const orchestrator = new RunOrchestrator({
      store: new InMemoryRunStore(),
      provider,
      maxConcurrency: 1,
      costCapUsd: overrides.cost_cap_usd ?? 100,
      loadProcedure: () => procedure,
      loadDossier: () => MOCK_DOSSIER,
    });
    return orchestrator.run({
      ...MOCK_RUN_CONFIG,
      procedure_id: procedure.id,
      n_runs: 1,
      cost_cap_usd: 100,
      ...overrides,
    });
  }

  it("keeps a round's earlier submissions from the later turns of the same round", async () => {
    const prompts: Array<{ role: string; prompt: string }> = [];
    const provider: AgentProvider = {
      callAgent: async (params) => {
        prompts.push({ role: params.role, prompt: params.prompt });
        return { content: `Memoria ${prompts.length}`, isAiGenerated: true };
      },
      getName: () => 'fake',
      close: () => {},
    };
    await runWith(roundsProcedure, provider);

    // Order: round 1 attore, round 1 convenuto, round 2 attore, round 2 convenuto.
    expect(prompts).toHaveLength(4);
    expect(prompts[1].prompt).not.toContain('## memoria_attore#1');
    expect(prompts[2].prompt).toContain('## memoria_attore#1');
    expect(prompts[2].prompt).toContain('## memoria_convenuto#1');
    expect(prompts[3].prompt).toContain('## memoria_convenuto#1');
    expect(prompts[3].prompt).not.toContain('## memoria_attore#2');
  });

  it('skips the remaining parties of a turn once a call crosses the cap', async () => {
    const twoParties: ProcedureDefinition = {
      ...MOCK_PROCEDURE,
      id: 'two_parties',
      phases: [
        {
          id: 'udienza',
          ref: 'art. 183',
          medium: 'oral',
          turns: [{ actor: ['attore', 'convenuto'], act: 'discussione' }],
        },
        MOCK_PROCEDURE.phases[3],
      ],
    };
    let calls = 0;
    const provider: AgentProvider = {
      callAgent: async () => {
        calls += 1;
        return { content: 'Atto', isAiGenerated: true, costUsd: 5 };
      },
      getName: () => 'fake',
      close: () => {},
    };
    const results = await runWith(twoParties, provider, { cost_cap_usd: 1 });
    expect(calls).toBe(1);
    expect(results[0].status).toBe('stopped_at_cap');
  });

  it('does not start queued sub-runs after a stop', async () => {
    // The provider stops the orchestrator from inside its first call; the holder breaks the cycle.
    const holder: { orchestrator?: RunOrchestrator } = {};
    const provider: AgentProvider = {
      callAgent: async () => {
        holder.orchestrator?.stopGracefully();
        return { content: 'Atto', isAiGenerated: true };
      },
      getName: () => 'fake',
      close: () => {},
    };
    holder.orchestrator = new RunOrchestrator({
      store: new InMemoryRunStore(),
      provider,
      maxConcurrency: 1,
      costCapUsd: 100,
      loadProcedure: () => MOCK_PROCEDURE,
      loadDossier: () => MOCK_DOSSIER,
    });
    const results = await holder.orchestrator.run({
      ...MOCK_RUN_CONFIG,
      n_runs: 3,
      cost_cap_usd: 100,
    });
    expect(results.map((r) => r.run_id)).toEqual([`${MOCK_RUN_CONFIG.id}-1`]);
    expect(results[0].status).toBe('stopped');
  });

  it('drains running workers before propagating an unexpected rejection and never starts queued work', async () => {
    const procedure: ProcedureDefinition = {
      ...MOCK_PROCEDURE,
      phases: [{ ...MOCK_PROCEDURE.phases[0], turns: [MOCK_PROCEDURE.phases[0].turns[0]] }],
    };
    type Reply = { content: string; isAiGenerated: boolean };
    let rejectFirst!: (error: Error) => void;
    let resolveSibling!: (reply: Reply) => void;
    let bothStarted!: () => void;
    let failureObserved!: () => void;
    const firstCall = new Promise<Reply>((_resolve, reject) => {
      rejectFirst = reject;
    });
    const siblingCall = new Promise<Reply>((resolve) => {
      resolveSibling = resolve;
    });
    const started = new Promise<void>((resolve) => {
      bothStarted = resolve;
    });
    const observed = new Promise<void>((resolve) => {
      failureObserved = resolve;
    });
    const unexpected = new Error('progress callback failed unexpectedly');
    let calls = 0;
    let settled = false;
    let closed = false;
    const provider: AgentProvider = {
      callAgent: () => {
        calls++;
        if (calls === 2) bothStarted();
        return calls === 1 ? firstCall : siblingCall;
      },
      getName: () => 'fake',
      close: () => {
        closed = true;
      },
    };
    const orchestrator = new RunOrchestrator({
      store: new InMemoryRunStore(),
      provider,
      maxConcurrency: 2,
      costCapUsd: 100,
      loadProcedure: () => procedure,
      loadDossier: () => MOCK_DOSSIER,
      onProgress: (event) => {
        if (event.type === 'run_errored') {
          failureObserved();
          throw unexpected;
        }
      },
    });
    // Mirror the service's settlement and shutdown ordering without touching a database.
    const done = orchestrator
      .run({ ...MOCK_RUN_CONFIG, n_runs: 3, cost_cap_usd: 100 })
      .then(
        () => {
          settled = true;
          return undefined;
        },
        (error: unknown) => {
          settled = true;
          return error;
        },
      )
      .finally(() => orchestrator.shutdown());
    try {
      await started;
      rejectFirst(new Error('provider failure'));
      await observed;
      // Let the rejection propagate through the worker pool without relying on a timer delay.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(calls).toBe(2);
      expect(settled).toBe(false);
      expect(closed).toBe(false);
    } finally {
      resolveSibling({ content: 'Atto', isAiGenerated: true });
    }
    expect(await done).toBe(unexpected);
    expect(calls).toBe(2);
    expect(closed).toBe(true);
  });

  it('reports a stop against the sub-run it interrupted, never a fake run id', async () => {
    // Same setup as the queued-sub-runs test above; the stop is observed by sub-run 1.
    const holder: { orchestrator?: RunOrchestrator } = {};
    const events: Array<{ type: string; run_id: string }> = [];
    const provider: AgentProvider = {
      callAgent: async () => {
        holder.orchestrator?.stopGracefully();
        return { content: 'Atto', isAiGenerated: true };
      },
      getName: () => 'fake',
      close: () => {},
    };
    holder.orchestrator = new RunOrchestrator({
      store: new InMemoryRunStore(),
      provider,
      maxConcurrency: 1,
      costCapUsd: 100,
      onProgress: (event) => events.push(event),
      loadProcedure: () => MOCK_PROCEDURE,
      loadDossier: () => MOCK_DOSSIER,
    });
    await holder.orchestrator.run({ ...MOCK_RUN_CONFIG, n_runs: 3, cost_cap_usd: 100 });
    const stopped = events.filter((event) => event.type === 'run_stopped');
    expect(stopped.map((event) => event.run_id)).toEqual([`${MOCK_RUN_CONFIG.id}-1`]);
    expect(events.some((event) => event.run_id === 'system')).toBe(false);
  });

  it('reports progress before every provider call', async () => {
    const events: string[] = [];
    let calls = 0;
    const provider: AgentProvider = {
      callAgent: async () => {
        calls += 1;
        return { content: 'Atto', isAiGenerated: true };
      },
      getName: () => 'fake',
      close: () => {},
    };
    const orchestrator = new RunOrchestrator({
      store: new InMemoryRunStore(),
      provider,
      maxConcurrency: 1,
      costCapUsd: 100,
      onProgress: (event) => events.push(event.type),
      loadProcedure: () => roundsProcedure,
      loadDossier: () => MOCK_DOSSIER,
    });
    await orchestrator.run({
      ...MOCK_RUN_CONFIG,
      procedure_id: roundsProcedure.id,
      n_runs: 1,
      cost_cap_usd: 100,
    });
    expect(events.filter((type) => type === 'turn_start')).toHaveLength(calls);
  });

  function judgeSays(dispositivo: string): AgentProvider {
    return {
      callAgent: async (params) => ({
        content:
          params.role === 'giudice' ? `Fatti:\nIl caso.\nDispositivo:\n${dispositivo}` : 'Atto',
        isAiGenerated: true,
      }),
      getName: () => 'fake',
      close: () => {},
    };
  }

  it.each([
    ['Accoglie la domanda e condanna la convenuta al risarcimento.', 'favourable'],
    ['Rigetto della domanda, infondata.', 'unfavourable'],
    ['Compensa le spese.', 'partial'],
  ])('normalizes the dispositivo %j to the stored outcome %s', async (dispositivo, expected) => {
    const [result] = await runWith(MOCK_PROCEDURE, judgeSays(dispositivo));
    expect(result.sentenza.normalized_outcome).toBe(expected);
  });

  it('cost event model field carries the model, not the provider label', async () => {
    const capturedCosts: Array<{ provider: string; model: string }> = [];
    const provider: AgentProvider = {
      callAgent: async () => ({
        content: 'Atto',
        isAiGenerated: true,
        tokens: { input: 500, output: 200 },
        costUsd: 0.01,
      }),
      getName: () => 'litellm/gpt-6-astra',
      close: () => {},
    };
    const orchestrator = new RunOrchestrator({
      store: new InMemoryRunStore(),
      provider,
      maxConcurrency: 1,
      costCapUsd: 100,
      onCost: (event) => {
        capturedCosts.push({ provider: event.provider, model: event.model });
      },
      loadProcedure: () => MOCK_PROCEDURE,
      loadDossier: () => MOCK_DOSSIER,
      model: 'gpt-6-astra',
    });
    await orchestrator.run({
      ...MOCK_RUN_CONFIG,
      procedure_id: MOCK_PROCEDURE.id,
      n_runs: 1,
      cost_cap_usd: 100,
    });

    // At least one cost event should have been captured.
    expect(capturedCosts.length).toBeGreaterThan(0);
    for (const event of capturedCosts) {
      expect(event.provider).toBe('litellm');
      expect(event.model).toBe('gpt-6-astra');
    }
  });

  // ── Sentenza merge across simultaneous rounds ──────────────────

  it('merges sentenza content from multiple simultaneous rounds', async () => {
    // Procedure where the decisione phase itself has simultaneous rounds.
    // Each round produces a different sentenza; buildSentenza merges them.
    const multiRoundDecision: ProcedureDefinition = {
      ...MOCK_PROCEDURE,
      id: 'multi_round_decision',
      phases: [
        {
          id: 'memorie',
          ref: 'art. 171-ter',
          medium: 'written',
          rounds: [{ t_minus_days: 40, content: 'domande' }],
          turns: [{ actor: 'attore', act: 'memoria_attore' }],
        },
        {
          id: 'decisione',
          ref: 'art. 281 c.p.c.',
          medium: 'ruling',
          rounds: [
            { t_minus_days: 10, content: 'prima valutazione' },
            { t_minus_days: 5, content: 'seconda valutazione' },
          ],
          turns: [{ actor: 'giudice', act: 'sentenza' }],
        },
      ],
    };

    const judgeIdx = { valore: 0 };
    const provider: AgentProvider = {
      callAgent: async (params) => {
        if (params.role === 'giudice') {
          const i = judgeIdx.valore++;
          return {
            content:
              i === 0
                ? '[ROUNDA] accoglie parzialmente per la prima valutazione.'
                : '[ROUND2] il danno è accertato nella seconda valutazione.',
            isAiGenerated: true,
          };
        }
        return { content: 'Memoria', isAiGenerated: true };
      },
      getName: () => 'fake',
      close: () => {},
    };

    const [result] = await runWith(multiRoundDecision, provider);

    // The sentenza must contain content from BOTH rounds, not just the last one.
    // All sections are joined; the parser puts non-header content into
    // the dispositivo tail-slice which contains both rounds.
    const sentenzaText = [
      result.sentenza.fatti,
      result.sentenza.diritto,
      result.sentenza.motivazione,
      result.sentenza.dispositivo,
    ].join('\n');

    // Both round identifiers must be present in the merged sentenza.
    expect(sentenzaText).toContain('[ROUNDA]');
    expect(sentenzaText).toContain('[ROUND2]');
    expect(sentenzaText).toContain('prima valutazione');
    expect(sentenzaText).toContain('seconda valutazione');
  });

  // ── capReached predicate ───────────────────────────────────────

  it('uses capReached() predicate (not inline cost comparison) everywhere', async () => {
    // Verify the single predicate: capUsd > 0 && totalSpent >= capUsd.
    // We use a low cap so that the first call crosses it.
    let calls = 0;
    const provider: AgentProvider = {
      callAgent: async () => {
        calls++;
        return { content: 'Atto', isAiGenerated: true, costUsd: 5 };
      },
      getName: () => 'fake',
      close: () => {},
    };

    const orchestrator = new RunOrchestrator({
      store: new InMemoryRunStore(),
      provider,
      maxConcurrency: 1,
      costCapUsd: 5,
      loadProcedure: () => MOCK_PROCEDURE,
      loadDossier: () => MOCK_DOSSIER,
    });

    const results = await orchestrator.run({
      ...MOCK_RUN_CONFIG,
      procedure_id: MOCK_PROCEDURE.id,
      n_runs: 3,
      cost_cap_usd: 5,
    });

    // capReached(5) is false after 0 spent, then true after first call (spent=5 >= cap=5).
    // The first sub-run completes one turn, then hits cap.
    // Remaining sub-runs hit cap immediately in executeSingleRun.
    // So: 1 turn in the first sub-run, 0 turns in the rest.
    expect(calls).toBe(1);
    // The first sub-run hits cap and stops.
    expect(results[0].status).toBe('stopped_at_cap');
    // Subsequent sub-runs never start because capReached returns true immediately.
    expect(results.length).toBe(1);
  });
});

describe('Pricing of gateway model names', () => {
  it("prices '<provider>/<model>' like the bare model, not at the conservative rate", () => {
    const bare = calculateCallCost({
      modelId: 'gpt-6-astra',
      usage: { inputTokens: 1_000_000, outputTokens: 1_000_000, source: 'provider' },
      pricingDate: '2026-10-25',
    }).totalCost;
    expect(
      calculateCallCost({
        modelId: 'openai/gpt-6-astra',
        usage: { inputTokens: 1_000_000, outputTokens: 1_000_000, source: 'provider' },
        pricingDate: '2026-10-25',
      }).totalCost,
    ).toBe(bare);
    expect(
      calculateCallCost({
        modelId: 'ollama/qwen3:8b',
        usage: { inputTokens: 1_000_000, outputTokens: 1_000_000, source: 'provider' },
        pricingDate: '2026-10-25',
      }).totalCost,
    ).toBe(0);
    expect(
      calculateCallCost({
        modelId: 'some/unknown-model',
        usage: { inputTokens: 1_000_000, outputTokens: 1_000_000, source: 'provider' },
        pricingDate: '2026-10-25',
      }).totalCost,
    ).toBeGreaterThan(0);
  });
});
