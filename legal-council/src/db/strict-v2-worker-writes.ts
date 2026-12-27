import type { StrictWorkerIdentity, StrictWorkerWrites } from '../types/strict-worker-contract.js';
import type {
  ChildCheckpoint,
  ChildTerminal,
  MachineCheckpoint,
  OpenTurn,
  Write,
} from '../types/run-store.js';
import {
  append,
  atomic,
  loadForWrite,
  makeNextCheckpoint,
  verifyWorkerLease,
  type AdapterOpts,
} from './strict-v2-worker-context.js';
import { createStrictV2ActorWrites } from './strict-v2-worker-actors.js';
import { publishStrictV2WorkerOutcome } from './strict-v2-worker-outcome.js';

// ─── Experimental strict-v2 worker-write bridge ──────────────────────────────
// NOT production-ready or replay-safe. Settlement publications share the journal
// transaction, but stale writes still fail closed instead of replaying a receipt.
// This bridge must not be wired into launch or resume.

/**
 * Prototype StrictWorkerWrites adapter; not suitable for production execution.
 */
export function strictV2WorkerWrites(opts: AdapterOpts): StrictWorkerWrites {
  const { db } = opts;
  const actorWrites = createStrictV2ActorWrites(opts);

  function openTurn(
    owner: StrictWorkerIdentity,
    write: Write,
    machine: MachineCheckpoint,
    turn: OpenTurn,
  ): ChildCheckpoint {
    const rootId = write.lease.rootId;
    const cp = loadForWrite(opts, owner, write);
    if (cp.openTurn || cp.terminal) throw new Error('Cannot open turn');
    const next = makeNextCheckpoint(cp, turn, machine, null);
    append(opts, owner, 'open', rootId, write.childId, { turnAct: turn.turn.act }, cp, next);
    return next;
  }

  function checkpointTurn(
    owner: StrictWorkerIdentity,
    write: Write,
    machine: MachineCheckpoint,
  ): ChildCheckpoint {
    const rootId = write.lease.rootId;
    const cp = loadForWrite(opts, owner, write);
    if (
      !cp.openTurn ||
      cp.openTurn.actors.some(
        ({ progress }) => progress.state !== 'succeeded' || !progress.costComplete,
      )
    )
      throw new Error('Cannot checkpoint incomplete turn');
    const next = makeNextCheckpoint(cp, null, machine, null);
    append(opts, owner, 'checkpoint', rootId, write.childId, {}, cp, next);
    return next;
  }

  function finishChild(
    owner: StrictWorkerIdentity,
    write: Write,
    machine: MachineCheckpoint,
    terminal: ChildTerminal,
  ): ChildCheckpoint {
    const rootId = write.lease.rootId;
    const cp = loadForWrite(opts, owner, write);
    if (cp.terminal) throw new Error('Child already terminal');
    const next = makeNextCheckpoint(cp, cp.openTurn, machine, terminal);
    publishStrictV2WorkerOutcome(db, write, cp, machine, terminal);
    append(opts, owner, 'finish', rootId, write.childId, { status: terminal.status }, cp, next);
    return next;
  }

  return {
    verifyLease: (owner, lease) => verifyWorkerLease(opts, owner, lease),
    openTurn: (...args) => atomic(db, () => openTurn(...args)),
    ...actorWrites,
    checkpointTurn: (...args) => atomic(db, () => checkpointTurn(...args)),
    finishChild: (...args) => atomic(db, () => finishChild(...args)),
  };
}
