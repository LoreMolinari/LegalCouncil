// ─── Engine Module Exports ───────────────────────────────────────────────────
// Central import point for all engine components.

// Types
export * from '../types/engine.js';

// Procedure loading
export { loadBundledProcedures, loadProcedureById, loadAllProcedures } from './procedure-loader.js';

// State machine
export {
  type MachineState,
  type StatePosition,
  createMachineState,
  advanceTurn,
  completeTurn,
  stopAtCap,
  errorState,
  isReady,
  getProgress,
  evaluateCondition,
} from './state-machine.js';

// Re-export TurnRoundDef from types (used by state machine)
export type { TurnRoundDef } from '../types/engine.js';

// Turn resolution
export { resolveTurn, buildTurnPrompt } from './turn-resolution.js';

// Providers: the types the agent-provider seam uses, and the run-path adapter
export type {
  AgentProvider,
  AgentCallParams,
  AgentCallResult,
  CostBreakdown,
  ModelEntry,
  ModelPricing,
  ModelTier,
  PricingProvenance,
  ProviderFamily,
} from './providers/types.js';

export { OpenAICompatibleAgentProvider, type OpenAICompatibleOptions } from './turn-resolution.js';

export { ChatCompletionError } from './chat-stream.js';

// Price table and per-call cost (estimates; see cost.ts)
export { capabilityTable } from './providers/models.js';
export { calculateCallCost } from './providers/cost.js';

// Transcript & cost tracking
export { TranscriptWriter, CostTracker } from './transcript-writer.js';
export type { LegacyRunStore as RunStore } from '../types/run-store.js';

// Axis derivation
export { deriveAxesFromDossier } from './axis-derivation.js';

// Run orchestrator
export { RunOrchestrator } from './run-orchestrator.js';
export type { ProgressEvent } from '../types/engine.js';

// Cost estimation
export {
  estimateCost,
  type CostEstimate,
  type CostBreakdown as EngineCostBreakdown,
} from './cost-estimation.js';

// Procedure definitions
export { validateProcedure, validateProcedures } from '../core/procedures/validator.js';
export {
  toProcedureList,
  procedureApplies,
  type ProcedureDefinitionWithMeta,
  type ProcedureListEntry,
} from '../core/procedures/types.js';
