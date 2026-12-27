import type {
  ChildCheckpoint,
  Lease,
  LoadedRun,
  MachineCheckpoint,
  RunSnapshot,
} from '../types/run-store.js';
import { isDeepStrictEqual } from 'node:util';
import { createMachineState, type MachineState } from './state-machine.js';

const rootsKey = Symbol.for('legal-council.strict-v2.worker-roots.v1');
export const activeWorkerRoots = ((
  globalThis as typeof globalThis & {
    [rootsKey]?: Set<string>;
  }
)[rootsKey] ??= new Set<string>());

/** Safety net against a procedure that never ends; replay enforces the same bound. */
export const STRICT_TURN_LIMIT = 5000;
export class Failure extends Error {
  constructor(
    readonly kind: 'error' | 'uncertain',
    message: string,
  ) {
    super(message);
  }
}
export class CleanCheckpointInterruption extends Failure {
  constructor() {
    super('error', 'Interrupted at clean boundary');
  }
}
export function check(value: unknown, message: string): asserts value {
  if (!value) throw new Failure('error', message);
}
export function freeze(value: unknown): void {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
}
function ambiguous(cp: ChildCheckpoint): boolean {
  return !!cp.openTurn?.actors.some(
    ({ progress }) =>
      progress.state === 'dispatched' ||
      progress.state === 'uncertain' ||
      (progress.state === 'succeeded' && !progress.costComplete),
  );
}
export function ensureUnambiguous(view: LoadedRun): void {
  if (view.children.some(ambiguous))
    throw new Failure('uncertain', 'Ambiguous actor or incomplete cost blocks execution');
}
export function strictWorkerWrite(lease: Lease, checkpoint: ChildCheckpoint) {
  return { lease, childId: checkpoint.childId, expectedRevision: checkpoint.revision };
}
export function validateCapRefusalCheckpoint(
  previous: ChildCheckpoint,
  checkpoint: ChildCheckpoint,
): void {
  const expected = structuredClone(previous);
  expected.revision++;
  if (!isDeepStrictEqual(checkpoint, expected))
    throw new Failure('uncertain', 'Invalid durable cap refusal checkpoint');
}
export function toMachine(snapshot: RunSnapshot, cp: ChildCheckpoint): MachineState {
  const child = snapshot.children.find((c) => c.id === cp.childId);
  check(child, 'Unknown child');
  const state = createMachineState(snapshot.procedure, child.profile, child.axes);
  Object.assign(
    state,
    structuredClone({
      position: cp.machine.position,
      status: cp.machine.status,
      turnResults: cp.machine.turnResults,
      phaseSummary: cp.machine.phaseSummary,
      error: cp.machine.error,
    }),
  );
  return state;
}
export function save(state: MachineState, turnsTaken: number): MachineCheckpoint {
  check(
    state.status === 'running' ||
      state.status === 'completed' ||
      state.status === 'stopped' ||
      state.status === 'stopped_at_cap',
    'Invalid machine status',
  );
  return structuredClone({
    position: state.position,
    status: state.status,
    turnResults: state.turnResults,
    phaseSummary: state.phaseSummary,
    error: state.error,
    turnsTaken,
  });
}
