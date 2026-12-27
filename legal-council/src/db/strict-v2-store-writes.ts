import type { StrictWorkerIdentity, StrictWorkerWrites } from '../types/strict-worker-contract.js';
import type { RunStore, Write } from '../types/run-store.js';
import { strictV2Write } from './strict-v2-connection.js';
import {
  append,
  loadForWrite,
  makeNextCheckpoint,
  verifyWorkerLease,
  type AdapterOpts,
} from './strict-v2-worker-context.js';
import { publishStrictV2WorkerOutcome } from './strict-v2-worker-outcome.js';
import {
  createStrictV2StoreActorWrites,
  type StoreWriteContext,
} from './strict-v2-store-actors.js';

function createContext(
  options: AdapterOpts,
  verifyInFlight: (rootId: string, callId: string) => void,
  owner: StrictWorkerIdentity,
  validate: (rootId: string) => void,
  schema: () => void,
): StoreWriteContext {
  return {
    options,
    verifyInFlight,
    validate,
    schema,
    requireOwner: (actual) => {
      if (
        actual.pid !== process.pid ||
        actual.pid !== owner.pid ||
        actual.processIdentity !== owner.processIdentity ||
        actual.handshakeId !== owner.handshakeId ||
        owner.processIdentity !== options.processIdentity ||
        owner.handshakeId !== options.handshakeNonceId
      )
        throw new Error('Strict v2 worker identity mismatch');
    },
  };
}

function mutate<T>(
  context: StoreWriteContext,
  owner: StrictWorkerIdentity,
  write: Write,
  operation: () => T,
): T {
  context.requireOwner(owner);
  return strictV2Write(context.options.db, () => {
    context.validate(write.lease.rootId);
    const result = operation();
    context.validate(write.lease.rootId);
    return result;
  });
}

function createTurnWrites(
  context: StoreWriteContext,
): Pick<StrictWorkerWrites, 'openTurn' | 'checkpointTurn' | 'finishChild'> {
  const { options } = context;
  return {
    openTurn: (actual, write, machine, turn) =>
      mutate(context, actual, write, () => {
        const cp = loadForWrite(options, actual, write);
        if (cp.openTurn || cp.terminal) throw new Error('Cannot open turn');
        const next = makeNextCheckpoint(cp, turn, machine, null);
        append(
          options,
          actual,
          'open',
          write.lease.rootId,
          write.childId,
          { turnAct: turn.turn.act },
          cp,
          next,
        );
        return next;
      }),
    checkpointTurn: (actual, write, machine) =>
      mutate(context, actual, write, () => {
        const cp = loadForWrite(options, actual, write);
        if (
          !cp.openTurn ||
          cp.openTurn.actors.some(
            ({ progress }) => progress.state !== 'succeeded' || !progress.costComplete,
          )
        )
          throw new Error('Cannot checkpoint incomplete turn');
        const next = makeNextCheckpoint(cp, null, machine, null);
        append(options, actual, 'checkpoint', write.lease.rootId, write.childId, {}, cp, next);
        return next;
      }),
    finishChild: (actual, write, machine, terminal) =>
      mutate(context, actual, write, () => {
        const cp = loadForWrite(options, actual, write);
        if (cp.terminal) throw new Error('Child already terminal');
        const next = makeNextCheckpoint(cp, cp.openTurn, machine, terminal);
        publishStrictV2WorkerOutcome(options.db, write, cp, machine, terminal);
        append(
          options,
          actual,
          'finish',
          write.lease.rootId,
          write.childId,
          { status: terminal.status },
          cp,
          next,
        );
        return next;
      }),
  };
}

export function createStrictV2StoreWrites(
  options: AdapterOpts,
  verifyInFlight: (rootId: string, callId: string) => void,
  owner: StrictWorkerIdentity,
  validate: (rootId: string) => void,
  schema: () => void,
): StrictWorkerWrites {
  const context = createContext(options, verifyInFlight, owner, validate, schema);
  return {
    verifyLease: (actual, lease) => {
      context.requireOwner(actual);
      verifyWorkerLease(options, actual, lease);
    },
    ...createTurnWrites(context),
    ...createStrictV2StoreActorWrites(context),
  };
}

export function bindStrictV2Store(
  reader: RunStore,
  writes: StrictWorkerWrites,
  owner: StrictWorkerIdentity,
): RunStore {
  return {
    ...reader,
    openTurn: (write, machine, turn) => writes.openTurn(owner, write, machine, turn),
    dispatchActor: (write, index, callId) => {
      const result = writes.dispatchActor(owner, write, index, callId);
      if (result.kind !== 'created') throw new Error('Strict v2 dispatch replay rejected');
      return result.checkpoint;
    },
    actorSucceeded: (write, index, callId, result, cost, complete) =>
      writes.actorSucceeded(owner, write, index, callId, result, cost, complete),
    actorFailed: (write, index, callId, error, cost) =>
      writes.actorFailed(owner, write, index, callId, error, cost),
    checkpointTurn: (write, machine) => writes.checkpointTurn(owner, write, machine),
    finishChild: (write, machine, terminal) => writes.finishChild(owner, write, machine, terminal),
  };
}
