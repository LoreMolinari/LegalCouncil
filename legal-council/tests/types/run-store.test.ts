import { describe, expectTypeOf, it } from 'vitest';
import type { RunStore as PublicRunStore } from '../../src/engine/index.js';
import type {
  CostEvent,
  Dossier,
  ProcedureDefinition,
  RunConfig,
  Sentenza,
  TranscriptActType,
  TranscriptEntry,
  TurnDef,
} from '../../src/types/engine.js';
import type {
  ActorResult,
  ActorState,
  ChildCheckpoint,
  ChildStatus,
  ChildTerminal,
  CostRecord,
  Json,
  Lease,
  LegacyRunStore,
  LoadedRun,
  MachineCheckpoint,
  OpenTurn,
  ProviderSnapshot,
  RunSnapshot,
  RunStore,
  TranscriptAppend,
  Write,
} from '../../src/types/run-store.js';
import type { createRunStore } from '../../src/db/run-store.js';
import type { InMemoryRunStore } from '../helpers/in-memory-store.js';

describe('run store type contracts', () => {
  it('preserves the legacy engine API and adapters', () => {
    expectTypeOf<PublicRunStore>().toEqualTypeOf<LegacyRunStore>();
    expectTypeOf<ReturnType<typeof createRunStore>>().toEqualTypeOf<LegacyRunStore>();
    expectTypeOf<InMemoryRunStore>().toExtend<LegacyRunStore>();
    expectTypeOf<LegacyRunStore['recordTurn']>().toEqualTypeOf<
      (cost: CostRecord, entry: TranscriptAppend) => void
    >();
    expectTypeOf<LegacyRunStore>().not.toExtend<RunStore>();
  });

  it('defines the exact snapshot and checkpoint vocabulary', () => {
    expectTypeOf<Json>().toEqualTypeOf<
      null | boolean | number | string | Json[] | { [key: string]: Json }
    >();
    expectTypeOf<Lease>().toEqualTypeOf<{ rootId: string; epoch: number }>();
    expectTypeOf<ChildStatus>().toEqualTypeOf<'completed' | 'stopped' | 'stopped_at_cap'>();
    expectTypeOf<ProviderSnapshot>().toEqualTypeOf<{
      provider: 'openai' | 'anthropic' | 'litellm' | 'mock';
      baseUrl: string;
      model: string;
      maxTokens: number;
      maxTokensField: 'max_tokens' | 'max_completion_tokens';
      temperature: number | null;
      stream: boolean;
      streamUsage: boolean;
      timeoutMs: number;
      extraBody: { [key: string]: Json };
      credentialScope: string;
    }>();
    expectTypeOf<RunSnapshot>().toEqualTypeOf<{
      version: 1;
      engineRevision: string;
      root: RunConfig;
      children: RunConfig[];
      procedure: ProcedureDefinition;
      dossier: Dossier;
      provider: ProviderSnapshot;
      pricing: { [key: string]: Json };
    }>();
    expectTypeOf<MachineCheckpoint>().toEqualTypeOf<{
      position: { phaseIndex: number; turnIndex: number; roundIndex: number };
      status: 'running' | 'completed' | 'stopped' | 'stopped_at_cap';
      turnResults: Record<string, Record<string, string>>;
      phaseSummary: Array<{
        phaseId: string;
        status: 'pending' | 'in_progress' | 'completed' | 'skipped';
        turnsCompleted: number;
        turnsTotal: number;
      }>;
      error: string | null;
      turnsTaken: number;
    }>();
    expectTypeOf<ActorResult>().toEqualTypeOf<{
      content: string;
      actType: TranscriptActType;
      isAiGenerated: boolean;
    }>();
    expectTypeOf<ActorState>().toEqualTypeOf<
      | { state: 'pending' }
      | { state: 'dispatched'; callId: string }
      | { state: 'succeeded'; callId: string; result: ActorResult; costComplete: boolean }
      | { state: 'uncertain'; callId: string; error: string }
    >();
    expectTypeOf<OpenTurn>().toEqualTypeOf<{
      ordinal: number;
      phaseId: string;
      turn: Pick<TurnDef, 'actor' | 'act' | 'schema' | 'note' | 'guarantee'>;
      roundIndex: number | null;
      visible: boolean;
      actors: Array<{ actorId: string; progress: ActorState }>;
    }>();
    expectTypeOf<ChildTerminal>().toEqualTypeOf<{ status: ChildStatus; sentenza: Sentenza }>();
    expectTypeOf<ChildCheckpoint>().toEqualTypeOf<{
      version: 1;
      childId: string;
      revision: number;
      machine: MachineCheckpoint;
      openTurn: OpenTurn | null;
      terminal: ChildTerminal | null;
    }>();
    expectTypeOf<LoadedRun>().toEqualTypeOf<{
      snapshot: RunSnapshot;
      children: ChildCheckpoint[];
      recordedSpendUsd: number;
      capRefused?: boolean;
    }>();
    expectTypeOf<Write>().toEqualTypeOf<{
      lease: Lease;
      childId: string;
      expectedRevision: number;
    }>();
    expectTypeOf<{ state: 'dispatched' }>().not.toExtend<ActorState>();
    expectTypeOf<{
      state: 'succeeded';
      callId: string;
      result: ActorResult;
    }>().not.toExtend<ActorState>();
    expectTypeOf<'errored'>().not.toExtend<ChildStatus>();
    expectTypeOf<() => void>().not.toExtend<Json>();
  });

  it('pins all strict store method signatures', () => {
    expectTypeOf<RunStore>().toEqualTypeOf<{
      createSnapshot(lease: Lease, snapshot: RunSnapshot, initial: ChildCheckpoint[]): void;
      load(rootId: string): LoadedRun | null;
      openTurn(write: Write, machine: MachineCheckpoint, turn: OpenTurn): ChildCheckpoint;
      dispatchActor(write: Write, actorIndex: number, callId: string): ChildCheckpoint;
      actorSucceeded(
        write: Write,
        actorIndex: number,
        callId: string,
        result: ActorResult,
        cost: CostRecord | null,
        costComplete: boolean,
      ): { checkpoint: ChildCheckpoint; transcript: TranscriptEntry | null };
      actorFailed(
        write: Write,
        actorIndex: number,
        callId: string,
        redactedError: string,
        knownCost: CostRecord | null,
      ): ChildCheckpoint;
      checkpointTurn(write: Write, machine: MachineCheckpoint): ChildCheckpoint;
      finishChild(
        write: Write,
        machine: MachineCheckpoint,
        terminal: ChildTerminal,
      ): ChildCheckpoint;
      readTranscript(childId: string): TranscriptEntry[];
      readCostEvents(childId: string): CostEvent[];
    }>();
  });
});
