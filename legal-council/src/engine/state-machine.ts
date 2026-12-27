// ─── Procedure State Machine ─────────────────────────────────────────────────
// Drives the state machine that walks through a procedure definition's phases
// and turns, evaluating simulation profile conditions to determine which
// turns fire and in what order.
//
// State flow:
//   PENDING → RUNNING → [PHASE_1] → [PHASE_2] → ... → COMPLETED
//                        │                      │
//                        └── STOPPED_AT_CAP ──────┘
//                        └── ERRORED ─────────────┘

import {
  type PhaseDef,
  type ProcedureDefinition,
  type SimulationProfile,
  type Axis,
  type TurnRoundDef,
  type TurnDef,
} from '../types/engine.js';

// ── Machine State ────────────────────────────────────────────────────────────

type MachinePhaseState =
  'pending' | 'running' | 'completed' | 'stopped_at_cap' | 'stopped' | 'errored';

export interface StatePosition {
  /** Index into procedure definition phases array */
  phaseIndex: number;
  /** Index into the current phase's turns array (or -1 for before first turn) */
  turnIndex: number;
  /** For simultaneous rounds (e.g. memorie at T-40/T-20/T-10), which round we're on */
  roundIndex: number;
}

export interface MachineState {
  procedure: ProcedureDefinition;
  profile: SimulationProfile;
  axes: Axis[];
  position: StatePosition;
  status: MachinePhaseState;
  /** Turn results collected so far: phaseId → { turnAct → content } */
  turnResults: Record<string, Record<string, string>>;
  /** Phase-by-phase summary for monitoring */
  phaseSummary: PhaseSummary[];
  /** Errors that caused transition to errored */
  error: string | null;
}

interface PhaseSummary {
  phaseId: string;
  status: 'pending' | 'in_progress' | 'completed' | 'skipped';
  turnsCompleted: number;
  turnsTotal: number;
}

// ── Condition Evaluator ──────────────────────────────────────────────────────

/**
 * Evaluate a turn's `when` condition against the simulation profile and axes.
 * Supports conditions like:
 *   - "judge_role == active"
 *   - "evidence_contest"
 *   - "procedure_type == penal"
 *   - "true" / "false"
 */
export function evaluateCondition(
  condition: string | undefined,
  profile: SimulationProfile,
  procedure: ProcedureDefinition,
  _axes: Axis[],
): boolean {
  if (!condition || condition === 'true') return true;
  if (condition === 'false') return false;

  // "evidence_contest" → check profile toggle
  if (condition === 'evidence_contest') return profile.evidence_contest;

  // "judge_role == active"
  const jrm = condition.match(/judge_role\s*==\s*"?(\w+)"?/);
  if (jrm) return profile.judge_role === jrm[1];

  // "procedure_type == penal"
  const ptm = condition.match(/procedure_type\s*==\s*"?(\w+)"?/);
  if (ptm) return procedure.type === ptm[1];

  // Unknown `when` condition — reject the turn (silent truth was activating
  // turns on typos). Log a warning so the caller knows the condition was unrecognized.
  console.warn(`[state-machine] unknown when condition "${condition}"; turn skipped`);
  return false;
}

// ── Active Turns Resolver ────────────────────────────────────────────────────

/**
 * Get the list of turns that should fire for a given phase,
 * filtered by conditions and profile settings.
 */
function resolveTurns(
  phase: PhaseDef,
  profile: SimulationProfile,
  procedure: ProcedureDefinition,
  axes: Axis[],
): TurnFilterResult {
  const active: { turn: TurnDef; index: number }[] = [];

  for (let i = 0; i < phase.turns.length; i++) {
    const turn = phase.turns[i];
    if (evaluateCondition(turn.when, profile, procedure, axes)) {
      active.push({ turn, index: i });
    }
  }

  return { active };
}

interface TurnFilterResult {
  active: { turn: TurnDef; index: number }[];
}

// ── Simultaneous Round Resolver ──────────────────────────────────────────────

/**
 * For phases with simultaneous rounds (e.g. memorie at T-40, T-20, T-10),
 * return which rounds are active.
 */
function resolveRounds(phase: PhaseDef, _profile: SimulationProfile): TurnRoundDef[] {
  if (!phase.rounds) return [];
  return phase.rounds;
}

// ── State Machine Instance ───────────────────────────────────────────────────

export function createMachineState(
  procedure: ProcedureDefinition,
  profile: SimulationProfile,
  axes: Axis[],
): MachineState {
  return {
    procedure,
    profile,
    axes,
    position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
    status: 'pending',
    turnResults: {},
    phaseSummary: procedure.phases.map((p) => ({
      phaseId: p.id,
      status: 'pending',
      turnsCompleted: 0,
      turnsTotal:
        resolveTurns(p, profile, procedure, axes).active.length *
        Math.max(1, resolveRounds(p, profile).length),
    })),
    error: null,
  };
}

// ── Advance Turn Result ──────────────────────────────────────────────────────

export interface AdvanceTurnResult {
  phase: PhaseDef;
  turn: {
    actor: string | string[];
    act: string;
    schema?: string;
    note?: string;
    guarantee?: string;
  };
  roundIndex?: number;
}

/**
 * Advance the state machine by one turn.
 * Returns the next turn to execute, or null if the phase is complete
 * and we should move to the next phase.
 */
export function advanceTurn(state: MachineState): AdvanceTurnResult | null {
  // Allow advancing from pending or running states
  if (state.status !== 'running' && state.status !== 'pending') return null;

  const phases = state.procedure.phases;

  // Bounds check
  if (state.position.phaseIndex >= phases.length) {
    state.status = 'completed';
    return null;
  }

  const phase = phases[state.position.phaseIndex];
  const filtered = resolveTurns(phase, state.profile, state.procedure, state.axes);

  const rounds = resolveRounds(phase, state.profile);
  if (rounds.length > 0) {
    // Simultaneous rounds (like memorie) repeat the phase's turns: every active turn fires once per
    // round, round by round. The orchestrator reads the round from the returned roundIndex.
    while (state.position.roundIndex < rounds.length) {
      if (state.position.turnIndex < filtered.active.length) {
        const roundIndex = state.position.roundIndex;
        const { turn } = filtered.active[state.position.turnIndex];
        state.position.turnIndex++;

        const summary = state.phaseSummary[state.position.phaseIndex];
        if (summary) summary.status = 'in_progress';

        return {
          phase,
          turn: { ...turn, note: `T-${rounds[roundIndex].t_minus_days} days` },
          roundIndex,
        };
      }
      state.position.roundIndex++;
      state.position.turnIndex = 0;
    }
  } else if (state.position.turnIndex < filtered.active.length) {
    const { turn } = filtered.active[state.position.turnIndex];

    // Update phase summary
    const summary = state.phaseSummary[state.position.phaseIndex];
    if (summary) summary.status = 'in_progress';

    // Advance turn index for next call
    state.position.turnIndex++;

    return {
      phase,
      turn,
    };
  }

  // Phase complete — update summary and advance
  const summary = state.phaseSummary[state.position.phaseIndex];
  if (summary) {
    summary.status = 'completed';
    summary.turnsCompleted = filtered.active.length * Math.max(1, rounds.length);
  }

  state.position.turnIndex = 0;
  state.position.roundIndex = 0;
  state.position.phaseIndex++;

  // Check if we're done
  if (state.position.phaseIndex >= phases.length) {
    state.status = 'completed';
    return null;
  }

  // Advance to next phase (recursive call)
  return advanceTurn(state);
}

/**
 * Mark the current turn as completed with its result.
 */
export function completeTurn(
  state: MachineState,
  phaseId: string,
  actName: string,
  content: string,
): void {
  if (!state.turnResults[phaseId]) {
    state.turnResults[phaseId] = {};
  }
  state.turnResults[phaseId][actName] = content;
}

/**
 * Mark the machine as stopped at cost cap.
 */
export function stopAtCap(state: MachineState): void {
  state.status = 'stopped_at_cap';
}

/**
 * Mark the machine as stopped by the user, at a turn boundary.
 */
export function stopByUser(state: MachineState): void {
  state.status = 'stopped';
}

/**
 * Mark the machine as errored.
 */
export function errorState(state: MachineState, error: string): void {
  state.status = 'errored';
  state.error = error;
}

/**
 * Check if the machine is ready to advance.
 * Also allows advancing from "pending" state.
 */
export function isReady(state: MachineState): boolean {
  return state.status === 'running' || state.status === 'pending';
}

/**
 * Get progress: { currentPhase, totalPhases, currentTurn, totalTurns, overallProgress }
 */
export function getProgress(state: MachineState): {
  currentPhase: string;
  totalPhases: number;
  currentTurn: number;
  totalTurns: number;
  overallProgress: number; // 0..1
} {
  const phases = state.procedure.phases;
  let totalTurns = 0;
  let completedTurns = 0;

  for (let i = 0; i < phases.length; i++) {
    const phase = phases[i];
    const filtered = resolveTurns(phase, state.profile, state.procedure, state.axes);
    totalTurns += filtered.active.length;

    if (i < state.position.phaseIndex) {
      completedTurns += filtered.active.length;
    } else if (i === state.position.phaseIndex) {
      completedTurns += state.position.turnIndex;
    }
  }

  return {
    currentPhase: state.procedure.phases[state.position.phaseIndex]?.id ?? 'done',
    totalPhases: phases.length,
    currentTurn: state.position.turnIndex,
    totalTurns: totalTurns,
    overallProgress: totalTurns > 0 ? completedTurns / totalTurns : 0,
  };
}

// ── Turn bookkeeping helpers ─────────────────────────────────────────────────

/**
 * Compute the turn-result key used by {@link completeTurn}.
 * Simultaneous rounds append `#<roundNumber>` to the act name.
 */
export function turnKey(act: string, roundIndex: number | undefined): string {
  if (roundIndex === undefined) return act;
  return `${act}#${roundIndex + 1}`;
}

/**
 * Return only the phase-act results that belong to rounds *other* than
 * the given one, so simultaneous rounds do not see each other's submissions.
 */
export function priorTurnsFor(
  phaseActs: Record<string, string>,
  _act: string,
  roundIndex: number | undefined,
): Record<string, string> {
  if (roundIndex === undefined) return phaseActs;
  return Object.fromEntries(
    Object.entries(phaseActs).filter(([key]) => !key.endsWith(`#${roundIndex + 1}`)),
  );
}
