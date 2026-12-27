import type { ProcedureDefinition, RunConfig, TranscriptEntry } from '../types/engine.js';
import type { LegacyRunStore } from '../types/run-store.js';
import { createMachineState, type MachineState } from './state-machine.js';
import { replayTranscript, type ReplayCheckpoint } from './replay-transcript.js';

interface PreparedResume {
  state: MachineState;
  transcript: TranscriptEntry[];
  checkpoint: ReplayCheckpoint;
}

/** Validate the whole launch before any worker can call the provider. */
export function prepareResumption(
  children: RunConfig[],
  store: LegacyRunStore,
  loadProcedure: (config: RunConfig) => ProcedureDefinition | undefined,
): { prepared: Map<string, PreparedResume>; totalSpent: number } {
  const prepared = new Map<string, PreparedResume>();
  const errors = new Map<string, string>();
  let totalSpent = 0;
  for (const child of children) {
    try {
      const spend = store.runSpend(child.id);
      if (!Number.isFinite(spend) || spend < 0) throw new Error('Unsafe resume: invalid spend');
      totalSpent += spend;
      prepared.set(child.id, prepareChild(child, store, loadProcedure(child)));
    } catch (err) {
      errors.set(child.id, err instanceof Error ? err.message : String(err));
    }
  }
  if (errors.size) {
    throw new Error(
      `Resume preflight failed: ${[...errors].map(([id, error]) => `${id}: ${error}`).join('; ')}`,
    );
  }
  return { prepared, totalSpent };
}

function prepareChild(
  config: RunConfig,
  store: LegacyRunStore,
  procedure?: ProcedureDefinition,
): PreparedResume {
  if (!procedure) throw new Error(`Procedure "${config.procedure_id}" not found`);
  if (procedure.version !== config.procedure_version)
    throw new Error('Unsafe resume: procedure version mismatch');
  const transcript = store.readTranscript(config.id);
  const state = createMachineState(procedure, config.profile, config.axes);
  state.status = 'running';
  const checkpoint = replayTranscript(state, config.id, transcript);
  const costs = store.readCostEvents(config.id);
  // Costs have no transcript foreign key: detect provable orphans, not all of them.
  if (
    costs.length > transcript.length + checkpoint.invisibleActors ||
    costs.some(
      (cost) =>
        !Number.isFinite(cost.cost_usd) ||
        cost.cost_usd <= 0 ||
        !Number.isFinite(Date.parse(cost.timestamp)),
    ) ||
    (costs.length > 0 && transcript.length === 0) ||
    (transcript.length > 0 &&
      costs.some(
        (cost) =>
          Date.parse(cost.timestamp) > Date.parse(transcript[transcript.length - 1].timestamp),
      ))
  ) {
    throw new Error('Unsafe resume: cost events may include an unrecorded response');
  }
  return { state, transcript, checkpoint };
}
