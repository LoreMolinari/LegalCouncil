// ─── State Machine Tests ─────────────────────────────────────────────────────
// Tests the procedure state machine: phase progression, turn filtering,
// conditional turns, and state transitions.

import { describe, it, expect, vi } from 'vitest';
import type { ProcedureDefinition } from '../../src/types/engine.js';
import {
  createMachineState,
  advanceTurn,
  completeTurn,
  stopAtCap,
  errorState,
  isReady,
  getProgress,
  evaluateCondition,
} from '../../src/engine/state-machine.js';

const SAMPLE_PROCEDURE = {
  id: 'test_civil',
  version: 1,
  label_it: 'Test Procedure',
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
        { actor: 'attore', act: 'citazione' },
        { actor: 'giudice', act: 'decreto' },
      ],
    },
    {
      id: 'response',
      ref: 'art. 166',
      medium: 'written' as const,
      turns: [{ actor: 'convenuto', act: 'comparsa' }],
    },
    {
      id: 'evidence',
      ref: 'art. 183',
      medium: 'oral' as const,
      turns: [
        { actor: 'giudice', act: 'ordinanza', when: 'judge_role == active' },
        { actor: 'attore', act: 'proposta_prove' },
        { actor: 'convenuto', act: 'opposizione', when: 'evidence_contest' },
      ],
    },
  ],
  outcome: {
    raw: 'Sentenza_civile',
    presentazione: ['fatti', 'diritto', 'motivazione', 'dispositivo'],
    normalized: ['favourable', 'partial', 'unfavourable'],
  },
};

const BASE_PROFILE = {
  fidelity: 'full' as const,
  medium: 'both' as const,
  judge_role: 'referee' as const,
  evidence_contest: false,
  length: 'standard' as const,
};

const ACTIVE_PROFILE = {
  ...BASE_PROFILE,
  judge_role: 'active' as const,
  evidence_contest: true,
};

describe('State Machine', () => {
  describe('initialization', () => {
    it('creates pending state', () => {
      const state = createMachineState(SAMPLE_PROCEDURE, BASE_PROFILE, []);
      expect(state.status).toBe('pending');
      expect(state.position.phaseIndex).toBe(0);
      expect(state.position.turnIndex).toBe(0);
    });

    it('tracks all phase summaries', () => {
      const state = createMachineState(SAMPLE_PROCEDURE, BASE_PROFILE, []);
      expect(state.phaseSummary).toHaveLength(3);
      expect(state.phaseSummary[0].status).toBe('pending');
      expect(state.phaseSummary[1].status).toBe('pending');
      expect(state.phaseSummary[2].status).toBe('pending');
    });
  });

  describe('advanceTurn', () => {
    it('returns the first turn of the first phase', () => {
      const state = createMachineState(SAMPLE_PROCEDURE, BASE_PROFILE, []);
      // First call advances to phase 0, turn 0
      const t1 = advanceTurn(state);
      expect(t1).not.toBeNull();
      expect(t1!.phase.id).toBe('filing');
      expect(t1!.turn.act).toBe('citazione');

      // Second turn
      const t2 = advanceTurn(state);
      expect(t2).not.toBeNull();
      expect(t2!.turn.act).toBe('decreto');
    });

    it('handles conditional turns correctly', () => {
      const stateActive = createMachineState(SAMPLE_PROCEDURE, ACTIVE_PROFILE, []);
      const stateReferee = createMachineState(SAMPLE_PROCEDURE, BASE_PROFILE, []);

      // Skip filing and response phases
      advanceTurn(stateActive); // filing
      advanceTurn(stateActive); // filing
      advanceTurn(stateReferee); // filing
      advanceTurn(stateReferee); // filing
      advanceTurn(stateActive); // response
      advanceTurn(stateReferee); // response

      // Now at evidence phase
      const activeTurn = advanceTurn(stateActive);
      expect(activeTurn).not.toBeNull();
      expect(activeTurn!.turn.act).toBe('ordinanza'); // judge_role == active turns on

      const refTurn = advanceTurn(stateReferee);
      expect(refTurn).not.toBeNull();
      expect(refTurn!.turn.act).toBe('proposta_prove'); // judge_role == active is off, skip to next
    });

    it('skips evidence_contest turns when off', () => {
      const state = createMachineState(SAMPLE_PROCEDURE, BASE_PROFILE, []);

      // Advance to evidence phase
      advanceTurn(state);
      advanceTurn(state);
      advanceTurn(state);
      const evidenceTurn = advanceTurn(state);
      expect(evidenceTurn).not.toBeNull();
      expect(evidenceTurn!.turn.act).toBe('proposta_prove');
    });

    it('includes evidence_contest turns when on', () => {
      const state = createMachineState(SAMPLE_PROCEDURE, ACTIVE_PROFILE, []);

      // Advance to evidence phase
      advanceTurn(state);
      advanceTurn(state);
      advanceTurn(state);
      const evidenceTurn = advanceTurn(state);
      expect(evidenceTurn).not.toBeNull();
      expect(evidenceTurn!.turn.act).toBe('ordinanza'); // first in evidence
    });

    it('completes and transitions through phases', () => {
      const state = createMachineState(SAMPLE_PROCEDURE, BASE_PROFILE, []);

      // Collect all turns
      const turns: string[] = [];
      while (isReady(state)) {
        const t = advanceTurn(state);
        if (t) turns.push(t.turn.act);
      }

      expect(turns).toEqual(['citazione', 'decreto', 'comparsa', 'proposta_prove']);
      expect(state.status).toBe('completed');
    });

    it('fires each active turn once per simultaneous round, then leaves the phase', () => {
      const procedure = {
        ...SAMPLE_PROCEDURE,
        phases: [
          {
            id: 'memorie',
            ref: 'art. 171-ter',
            medium: 'written' as const,
            rounds: [
              { t_minus_days: 40, content: 'domande' },
              { t_minus_days: 20, content: 'repliche' },
            ],
            turns: [{ actor: ['attore', 'convenuto'], act: 'memoria', schema: 'Memoria' }],
          },
          SAMPLE_PROCEDURE.phases[1],
        ],
      };
      const state = createMachineState(procedure, BASE_PROFILE, []);
      expect(state.phaseSummary[0].turnsTotal).toBe(2);

      const steps: Array<[string, number | undefined]> = [];
      while (isReady(state)) {
        const t = advanceTurn(state);
        if (t) steps.push([t.turn.act, t.roundIndex]);
      }

      expect(steps).toEqual([
        ['memoria', 0],
        ['memoria', 1],
        ['comparsa', undefined],
      ]);
      expect(state.phaseSummary[0].turnsCompleted).toBe(2);
    });

    it('returns null when completed', () => {
      const state = createMachineState(SAMPLE_PROCEDURE, BASE_PROFILE, []);
      while (isReady(state)) {
        advanceTurn(state);
      }
      expect(advanceTurn(state)).toBeNull();
      expect(state.status).toBe('completed');
    });
  });

  describe('completeTurn', () => {
    it('stores turn results', () => {
      const state = createMachineState(SAMPLE_PROCEDURE, BASE_PROFILE, []);
      advanceTurn(state); // filing phase
      completeTurn(state, 'filing', 'citazione', 'ContoX ...');

      expect(state.turnResults['filing']['citazione']).toBe('ContoX ...');
    });
  });

  describe('state transitions', () => {
    it('can be stopped at cap', () => {
      const state = createMachineState(SAMPLE_PROCEDURE, BASE_PROFILE, []);
      stopAtCap(state);
      expect(state.status).toBe('stopped_at_cap');
      expect(isReady(state)).toBe(false);
    });

    it('can be errored', () => {
      const state = createMachineState(SAMPLE_PROCEDURE, BASE_PROFILE, []);
      errorState(state, 'Provider timeout');
      expect(state.status).toBe('errored');
      expect(state.error).toBe('Provider timeout');
      expect(isReady(state)).toBe(false);
    });

    it('cannot advance when stopped', () => {
      const state = createMachineState(SAMPLE_PROCEDURE, BASE_PROFILE, []);
      stopAtCap(state);
      expect(advanceTurn(state)).toBeNull();
    });
  });

  describe('progress', () => {
    it('tracks overall progress', () => {
      const state = createMachineState(SAMPLE_PROCEDURE, BASE_PROFILE, []);
      const progress = getProgress(state);
      expect(progress.currentPhase).toBe('filing');
      expect(progress.overallProgress).toBe(0);

      advanceTurn(state);
      const progress2 = getProgress(state);
      expect(progress2.overallProgress).toBeGreaterThan(0);
    });
  });

  describe('evaluateCondition', () => {
    it('returns true for undefined', () => {
      expect(evaluateCondition(undefined, BASE_PROFILE, SAMPLE_PROCEDURE, [])).toBe(true);
    });

    it("returns true for 'true'", () => {
      expect(evaluateCondition('true', BASE_PROFILE, SAMPLE_PROCEDURE, [])).toBe(true);
    });

    it("returns false for 'false'", () => {
      expect(evaluateCondition('false', BASE_PROFILE, SAMPLE_PROCEDURE, [])).toBe(false);
    });

    it('evaluates evidence_contest', () => {
      expect(evaluateCondition('evidence_contest', BASE_PROFILE, SAMPLE_PROCEDURE, [])).toBe(false);
      expect(evaluateCondition('evidence_contest', ACTIVE_PROFILE, SAMPLE_PROCEDURE, [])).toBe(
        true,
      );
    });

    it('evaluates judge_role conditions', () => {
      expect(evaluateCondition('judge_role == active', BASE_PROFILE, SAMPLE_PROCEDURE, [])).toBe(
        false,
      );
      expect(evaluateCondition('judge_role == active', ACTIVE_PROFILE, SAMPLE_PROCEDURE, [])).toBe(
        true,
      );
    });

    // ── Fix #1: Penal procedure condition uses type, not id ──────────────────

    it('evaluates procedure_type against procedure.type', () => {
      const penalProcedure: ProcedureDefinition = {
        ...SAMPLE_PROCEDURE,
        id: 'penal_dibattimento',
        type: 'penal',
      };
      const civilProcedure: ProcedureDefinition = {
        ...SAMPLE_PROCEDURE,
        id: 'civil_ordinary',
        type: 'civil',
      };

      // Penal condition fires for penal procedures
      expect(evaluateCondition('procedure_type == penal', BASE_PROFILE, penalProcedure, [])).toBe(
        true,
      );
      // Penal condition does NOT fire for civil procedures
      expect(evaluateCondition('procedure_type == penal', BASE_PROFILE, civilProcedure, [])).toBe(
        false,
      );
      // Civil condition fires for civil procedures
      expect(evaluateCondition('procedure_type == civil', BASE_PROFILE, civilProcedure, [])).toBe(
        true,
      );
      // Penal procedure's id (penal_dibattimento) does NOT match 'penal' — that was the old bug
      expect(penalProcedure.id).not.toBe('penal');
    });

    // ── Fix #4: Unknown when conditions reject the turn ───────────────────────

    it('rejects unknown when conditions (was silently true)', () => {
      const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const result = evaluateCondition('typos_conditon_xyz', BASE_PROFILE, SAMPLE_PROCEDURE, []);
      expect(result).toBe(false);

      expect(spy).toHaveBeenCalledWith(
        '[state-machine] unknown when condition "typos_conditon_xyz"; turn skipped',
      );
      spy.mockRestore();
    });
  });
});
