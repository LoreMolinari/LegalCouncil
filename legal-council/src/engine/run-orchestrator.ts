// ─── Run Orchestrator ────────────────────────────────────────────────────────
// Orchestrates N parallel runs of the simulation, each walking through the
// procedure state machine. Monitors shared cost cap across all runs.
// Supports graceful stop at cap: finishes current act, saves partial transcript.
//
// Flow per run:
//   1. Create state machine from procedure definition + profile + axes
//   2. Loop: advanceTurn() → resolveTurn() → append to transcript → check cost cap
//   3. On cap hit: finish current actor, mark stopped_at_cap, save partial results
//   4. On completion: produce sentenza from final turn results
//
// Flow across runs:
//   - All runs share one cost budget (shared session budget)
//   - Concurrency limit controls parallelism
//   - Cap is checked after every act across all runs

import { randomUUID } from 'node:crypto';
import {
  type ProcedureDefinition,
  type Dossier,
  type RunConfig,
  type RunResult,
  type CostEvent,
  type ProgressEvent,
  type TranscriptEntry,
} from '../types/engine.js';
import {
  createMachineState,
  advanceTurn,
  completeTurn,
  stopAtCap,
  stopByUser,
  isReady,
  turnKey,
  priorTurnsFor,
  type AdvanceTurnResult,
  type MachineState,
} from './state-machine.js';
import { resolveTurn } from './turn-resolution.js';
import { TranscriptWriter, CostTracker } from './transcript-writer.js';
import type { LegacyRunStore, CostRecord, TranscriptAppend } from '../types/run-store.js';
import { type AgentProvider } from './providers/types.js';
import { redactForStorage } from '../core/redact.js';
import { ChatCompletionError } from './chat-stream.js';
import { actorCost, costNotification } from './actor-cost.js';
import { errorResult } from './run-error.js';
import { limitedConcurrency } from './limited-concurrency.js';
import { actorsForTurn } from './run-turn-actors.js';
import { buildSentenza } from './sentenza.js';

// ── Run Orchestrator ─────────────────────────────────────────────────────────

/** Upper bound on turns in one simulated run. */
const MAX_TURNS_PER_RUN = 5000;

interface RunOrchestratorConfig {
  /** Where transcript entries and cost events go (the database implementation lives in db/). */
  store: LegacyRunStore;
  /** AI provider for agent calls */
  provider: AgentProvider;
  /** Max concurrent runs */
  maxConcurrency: number;
  /** Cost cap in USD (shared across all runs) */
  costCapUsd: number;
  /** Callback for progress updates */
  onProgress?: (event: ProgressEvent) => void;
  /** Callback for cost updates */
  onCost?: (event: CostEvent) => void;
  /** Resolves a procedure definition by id. Runs fail when it returns undefined. */
  loadProcedure?: (procedureId: string) => ProcedureDefinition | undefined;
  /** Returns the dossier of a case. Runs fail when it returns undefined. */
  loadDossier?: (caseId: string) => Dossier | undefined;
  /** Model identifier used in cost events (separates provider from model). */
  model?: string;
}

interface ActorResolution {
  content: string;
  actType: 'written' | 'oral' | 'ruling';
  isAiGenerated: boolean;
  isVisible: boolean;
  cost?: CostRecord;
}

export class RunOrchestrator {
  private config: RunOrchestratorConfig;
  private transcriptWriter: TranscriptWriter;
  private costTracker: CostTracker;
  private totalSpent: number = 0;
  private stopRequested: boolean = false;
  private capStopped: boolean = false;
  private providerFailed: boolean = false;

  constructor(config: RunOrchestratorConfig) {
    this.config = config;
    this.transcriptWriter = new TranscriptWriter(config.store);
    this.costTracker = new CostTracker(config.store);
  }

  /**
   * Run N simulations in parallel, sharing one cost budget.
   * Each run gets its own set of axes (for variation).
   */
  async run(config: RunConfig): Promise<RunResult[]> {
    this.totalSpent = 0;
    this.stopRequested = false;
    this.capStopped = false;
    this.providerFailed = false;
    const results: RunResult[] = [];
    const runConfigs = this.distributeRuns(config);

    config.status = 'running';
    config.started_at = new Date().toISOString();

    this.config.onProgress?.({
      type: 'phase_start',
      run_id: config.id,
      progress: 0,
      total_runs: runConfigs.length,
      current_spend: this.totalSpent,
      cap: config.cost_cap_usd,
    });

    const limitedResults = await limitedConcurrency(
      runConfigs.map((rc) => () => this.executeSingleRun(rc)),
      this.config.maxConcurrency,
      () => {
        this.stopRequested = true;
      },
    );

    for (const result of limitedResults) {
      if (result) results.push(result);
    }

    if (results.some((r) => r.status === 'errored')) config.status = 'errored';
    else if (this.stopRequested) config.status = 'stopped';
    else if (this.capStopped) config.status = 'stopped_at_cap';
    else config.status = 'completed';
    config.completed_at = new Date().toISOString();
    return results;
  }

  /** Distribute N runs across different axis variations. */
  private distributeRuns(config: RunConfig): RunConfig[] {
    const runs: RunConfig[] = [];
    for (let i = 0; i < config.n_runs; i++) {
      runs.push({
        ...config,
        id: `${config.id}-${i + 1}`,
        status: 'pending',
        started_at: null,
        completed_at: null,
        total_spend_usd: 0,
        axes: config.axes.map((axis) => ({
          ...axis,
          effective_value: `${axis.effective_value}-r${i + 1}`,
        })),
      });
    }
    return runs;
  }

  /** Execute one sub-run end-to-end. */
  private async executeSingleRun(config: RunConfig): Promise<RunResult | null> {
    if (this.stopRequested || this.providerFailed) return null;
    if (this.capReached(config.cost_cap_usd)) {
      this.capStopped = true;
      return null;
    }
    const partialTranscript: TranscriptEntry[] = [];
    try {
      return await this.runPhases(config, partialTranscript);
    } catch (err) {
      // Any child failure, including progress/heartbeat callbacks, stops new work.
      // Already dispatched siblings still settle and publish before the run returns.
      this.providerFailed = true;
      const error = err instanceof Error ? err.message : String(err);
      this.config.onProgress?.({
        type: 'run_errored',
        run_id: config.id,
        current_spend: this.totalSpent,
        error: redactForStorage(error),
      });
      return errorResult(config, partialTranscript, error, this.costTracker);
    }
  }

  /** Runs all turns across all phases for one sub-run. */
  private async runPhases(
    config: RunConfig,
    partialTranscript: TranscriptEntry[],
  ): Promise<RunResult> {
    const procedure = this.loadProcedure(config);
    if (!procedure) throw new Error(`Procedure "${config.procedure_id}" not found`);
    const dossier = await this.loadDossier(config.case_id);
    const state = createMachineState(procedure, config.profile, config.axes);
    state.status = 'running';

    await this.executePhaseLoop(config, state, dossier, partialTranscript);

    return {
      run_id: config.id,
      status: this.finalStatus(state),
      transcript: partialTranscript,
      sentenza: buildSentenza(state, config),
      cost_events: this.costTracker.getEvents(config.id),
      total_spend_usd: this.costTracker.getRunSpend(config.id),
    };
  }

  private async executePhaseLoop(
    config: RunConfig,
    state: MachineState,
    dossier: Dossier,
    transcript: TranscriptEntry[],
  ): Promise<void> {
    let currentSequence = transcript.at(-1)?.sequence_number ?? 0;
    let turnsTaken = 0;
    while (isReady(state)) {
      if (++turnsTaken > MAX_TURNS_PER_RUN) {
        throw new Error(`Run exceeded ${MAX_TURNS_PER_RUN} turns without completing`);
      }
      if (this.stopRequested || this.providerFailed) {
        this.stopSubRun(state, config);
        break;
      }
      const turnResult = advanceTurn(state);
      if (!turnResult) continue;
      if (this.capReached(config.cost_cap_usd)) {
        this.capStopped = true;
        stopAtCap(state);
        this.config.onProgress?.({
          type: 'cap_reached',
          run_id: config.id,
          current_spend: this.totalSpent,
          cap: config.cost_cap_usd,
        });
        break;
      }
      // Use a mutable holder so that executeActors → runTurn → runPhases
      // share one sequence counter across all turns.
      const seq = { value: currentSequence };
      currentSequence = await this.runTurn(config, turnResult, state, dossier, seq, transcript);
    }
  }

  /** Execute one turn (all actors in the turn). Returns updated sequence. */
  private async runTurn(
    config: RunConfig,
    turnResult: AdvanceTurnResult,
    state: MachineState,
    dossier: Dossier,
    seq: { value: number },
    transcript: TranscriptEntry[],
  ): Promise<number> {
    const { phase, turn, roundIndex } = turnResult;
    const isVisible = phase.visible_in_transcript !== false;
    const { contents, capHitMidTurn } = await this.executeActors(
      config,
      state,
      turn,
      phase,
      roundIndex,
      isVisible,
      dossier,
      seq,
      transcript,
    );

    if (isVisible && contents.length > 0) {
      completeTurn(state, phase.id, turnKey(turn.act, roundIndex), contents.join('\n\n'));
    }
    this.config.onProgress?.({
      type: 'turn_complete',
      run_id: config.id,
      phase_id: phase.id,
      turn_act: turn.act,
      sequence_number: seq.value,
      current_spend: this.totalSpent,
      cap: config.cost_cap_usd,
    });
    if (capHitMidTurn) {
      this.capStopped = true;
      stopAtCap(state);
      this.config.onProgress?.({
        type: 'cap_reached',
        run_id: config.id,
        current_spend: this.totalSpent,
        cap: config.cost_cap_usd,
      });
    }
    return seq.value;
  }

  /** Resolve all actors for one turn, returning their content and whether cap was hit. */
  private async executeActors(
    config: RunConfig,
    state: MachineState,
    turn: AdvanceTurnResult['turn'],
    phase: AdvanceTurnResult['phase'],
    roundIndex: number | undefined,
    isVisible: boolean,
    dossier: Dossier,
    seq: { value: number },
    transcript: TranscriptEntry[],
  ): Promise<{ contents: string[]; capHitMidTurn: boolean }> {
    const actorIds = actorsForTurn(turn, phase);

    const priorActs = priorTurnsFor(state.turnResults[phase.id] ?? {}, turn.act, roundIndex);
    const providerName = this.config.provider.getName();
    const contents: string[] = [];
    let capHitMidTurn = false;
    for (const [actorIndex, actorId] of actorIds.entries()) {
      if (this.providerFailed) break;
      const resolution = await this.resolveActor(
        config,
        state,
        dossier,
        turn,
        actorId,
        priorActs,
        phase.rounds?.[roundIndex ?? 0],
        providerName,
        isVisible,
      );
      if (resolution == null) continue;
      this.publishResolution(config, phase, turn, actorId, resolution, seq, transcript);
      contents.push(resolution.content);
      if (actorIndex < actorIds.length - 1 && this.capReached(config.cost_cap_usd)) {
        capHitMidTurn = true;
        break;
      }
    }
    return { contents, capHitMidTurn };
  }

  private publishResolution(
    config: RunConfig,
    phase: AdvanceTurnResult['phase'],
    turn: AdvanceTurnResult['turn'],
    actorId: string,
    resolution: ActorResolution,
    seq: { value: number },
    transcript: TranscriptEntry[],
  ): void {
    const cost = resolution.cost ?? null;
    if (!resolution.isVisible) {
      if (cost) {
        this.publish(() => this.costTracker.record(cost));
        this.notifyCost(cost);
      }
      return;
    }
    seq.value++;
    const entry: TranscriptEntry = {
      id: `txn-${config.id}-${seq.value}-${randomUUID()}`,
      run_id: config.id,
      sequence_number: seq.value,
      actor: actorId,
      act_type: resolution.actType,
      content: resolution.content,
      is_ai_generated: resolution.isAiGenerated,
      phase_id: phase.id,
      turn_act: turn.act,
      timestamp: new Date().toISOString(),
    };
    // A visible costly turn writes its cost+entry atomically; a visible free turn just appends.
    this.publish(() => this.persistTurn(cost, entry));
    transcript.push(entry);
    if (cost) this.notifyCost(cost);
  }

  private publish(operation: () => void): void {
    try {
      operation();
    } catch (error) {
      this.providerFailed = true;
      throw error;
    }
  }

  /**
   * Persist a visible turn: its transcript entry always, and its cost event only when there is
   * one — written with the entry in a single transaction via recordTurn (item 8).
   */
  private persistTurn(cost: CostRecord | null | undefined, entry: TranscriptEntry): void {
    const append: TranscriptAppend = {
      id: entry.id,
      run_id: entry.run_id,
      actor: entry.actor,
      actType: entry.act_type,
      content: entry.content,
      isAiGenerated: entry.is_ai_generated,
      phaseId: entry.phase_id,
      turnAct: entry.turn_act,
    };
    if (cost) this.config.store.recordTurn(cost, append);
    else this.transcriptWriter.append(append);
  }

  /**
   * Resolve one actor's turn. Returns null if cap hit mid-call.
   * Handles cost tracking and progress events.
   */
  private async resolveActor(
    config: RunConfig,
    state: MachineState,
    dossier: Dossier,
    turn: AdvanceTurnResult['turn'],
    actorId: string,
    priorActs: Record<string, string>,
    roundInfo: { t_minus_days: number; content: string } | undefined,
    providerName: string,
    isVisible: boolean,
  ): Promise<ActorResolution | null> {
    this.config.onProgress?.({
      type: 'turn_start',
      run_id: config.id,
      turn_act: turn.act,
      current_spend: this.totalSpent,
      cap: config.cost_cap_usd,
    });
    let resolution: Awaited<ReturnType<typeof resolveTurn>>;
    try {
      resolution = await resolveTurn({
        procedure: state.procedure,
        profile: config.profile,
        axes: config.axes,
        dossier,
        statePosition: state.position,
        turn: { ...turn, actor: actorId },
        priorActs,
        turnRoundInfo: roundInfo,
        provider: this.config.provider,
      });
    } catch (err) {
      // Stop scheduling immediately even when the provider reports no cost or
      // persisting a known lower bound fails. Active calls must still drain.
      this.providerFailed = true;
      if (err instanceof ChatCompletionError && err.costUsd && err.costUsd > 0) {
        const record = this.applyCost(config, { costUsd: err.costUsd }, providerName, true);
        this.notifyCost(record);
      }
      throw err;
    }
    // Build the cost record and update in-memory spend once; caller persists and notifies.
    const cost = resolution.costUsd > 0 ? this.applyCost(config, resolution, providerName) : null;
    return {
      content: resolution.content,
      actType: resolution.actType,
      isAiGenerated: resolution.isAiGenerated,
      isVisible,
      cost: cost ?? undefined,
    };
  }

  /**
   * Build the CostRecord for a provider call and update in-memory spend exactly once.
   * Returns the record so the caller persists it (via recordTurn or recordCost) and then calls
   * notifyCost once durable.
   */
  private applyCost(
    config: RunConfig,
    resolution: { costUsd: number; tokens?: { input: number; output: number } },
    providerName: string,
    persist = false,
  ): CostRecord {
    const record = actorCost(config, resolution, providerName, this.config.model);
    this.totalSpent += resolution.costUsd;
    if (persist) this.costTracker.record(record);
    // Cost notification is deferred to the caller so that if the callback throws, the cost
    // event and transcript are already durable (persistTurn fires before notifyCost).
    return record;
  }

  private notifyCost(record: CostRecord): void {
    try {
      this.config.onCost?.(costNotification(record));
    } catch (error) {
      // Notify failure stops new work; existing work drains.
      this.providerFailed = true;
      throw error;
    }
  }

  /** Final status of the run after the phase loop ends. */
  private finalStatus(state: MachineState): 'completed' | 'stopped_at_cap' | 'stopped' | 'errored' {
    const s = state.status;
    return s === 'stopped_at_cap'
      ? 'stopped_at_cap'
      : s === 'stopped'
        ? 'stopped'
        : s === 'errored'
          ? 'errored'
          : 'completed';
  }

  private loadProcedure(config: RunConfig): ProcedureDefinition | undefined {
    return this.config.loadProcedure?.(config.procedure_id);
  }

  private async loadDossier(caseId: string): Promise<Dossier> {
    const dossier = this.config.loadDossier?.(caseId);
    if (!dossier) throw new Error(`Dossier not found for case ${caseId}`);
    return dossier;
  }

  /**
   * Ask every sub-run to stop at its next turn boundary. Each sub-run that is interrupted reports
   * its own `run_stopped` event with its run id (sub-runs that never started report nothing).
   */
  stopGracefully(): void {
    this.stopRequested = true;
  }

  /** Mark one sub-run stopped by the user and report it under its own run id. */
  private stopSubRun(state: MachineState, config: RunConfig): void {
    stopByUser(state);
    this.config.onProgress?.({
      type: 'run_stopped',
      run_id: config.id,
      current_spend: this.totalSpent,
    });
  }

  private capReached(capUsd: number): boolean {
    return capUsd > 0 && this.totalSpent >= capUsd;
  }

  get stoppedAtCap(): boolean {
    return this.capStopped;
  }
  get stopped(): boolean {
    return this.stopRequested;
  }

  shutdown(): void {
    this.config.provider.close();
  }
}
