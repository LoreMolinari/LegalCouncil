import type Database from 'better-sqlite3';
import type { CostEvent, TranscriptEntry } from '../types/engine.js';
import type {
  ChildCheckpoint,
  ChildTerminal,
  MachineCheckpoint,
  OpenTurn,
  Write,
} from '../types/run-store.js';
import {
  canonicalJson,
  verifyCanonicalJson,
  withStrictWrite,
  type StrictWriteContext,
} from './strict-integrity.js';
import { saveActorCheckpoint } from './strict-actors-helpers.js';
import {
  findActorReceipt,
  validateActorReplay,
  type ActorAction,
} from './strict-actors-receipts.js';
import {
  readActorView,
  validateView,
  validId,
  type ActorView,
  type StrictActorValidator,
} from './strict-actors-view.js';
import { listCostEventRows } from './cost-events.js';
import { listEngineTranscriptRows } from './transcripts.js';

/** Experimental only: the validator must prove transitions and complete cross-row history. */
export interface StrictTurnOperations {
  openTurn(write: Write, machine: MachineCheckpoint, turn: OpenTurn): ChildCheckpoint;
  checkpointTurn(write: Write, machine: MachineCheckpoint): ChildCheckpoint;
  finishChild(write: Write, machine: MachineCheckpoint, terminal: ChildTerminal): ChildCheckpoint;
  readTranscript(childId: string): TranscriptEntry[];
  readCostEvents(childId: string): CostEvent[];
}

type TurnAction =
  | { kind: 'openTurn'; machine: MachineCheckpoint; turn: OpenTurn }
  | { kind: 'checkpointTurn'; machine: MachineCheckpoint }
  | { kind: 'finishChild'; machine: MachineCheckpoint; terminal: ChildTerminal };

type SuccessRow = {
  root_id: string;
  generation: number;
  child_id: string;
  turn_ordinal: number;
  actor_index: number;
  state: string;
  payload_json: string;
  payload_sha256: string;
};

function successRow(
  db: Database.Database,
  view: ActorView,
  index: number,
  callId: string,
): SuccessRow {
  const turn = view.target.openTurn!;
  const row = db
    .prepare(
      `SELECT c.root_id, c.generation, c.child_id, c.turn_ordinal, c.actor_index,
    c.state, r.payload_json, r.payload_sha256 FROM strict_calls c JOIN strict_call_receipts r
    ON r.call_id = c.call_id AND r.operation = 'success' WHERE c.call_id = ?`,
    )
    .get(callId) as SuccessRow | undefined;
  if (
    !row ||
    row.root_id !== view.snapshot.root.id ||
    row.child_id !== view.target.childId ||
    row.turn_ordinal !== turn.ordinal ||
    row.actor_index !== index ||
    row.state !== 'committed' ||
    !verifyCanonicalJson(row.payload_json, row.payload_sha256)
  )
    throw new Error('Missing or invalid success receipt');
  return row;
}

/** Verify the existing success publication, rather than re-publishing it at turn retirement. */
function verifySuccess(db: Database.Database, view: ActorView, index: number): void {
  const turn = view.target.openTurn!;
  const actor = turn.actors[index];
  const progress = actor.progress;
  if (progress.state !== 'succeeded' || progress.costComplete !== true)
    throw new Error('Turn requires fully costed successful actors');
  const row = successRow(db, view, index, progress.callId);
  const p = JSON.parse(row.payload_json) as {
    write: Write;
    actorIndex: number;
    callId: string;
    result: typeof progress.result;
    cost: Extract<ActorAction, { kind: 'success' }>['cost'];
    costComplete: boolean;
  };
  if (
    !p?.write?.lease ||
    p.write.lease.rootId !== row.root_id ||
    p.write.lease.epoch !== row.generation ||
    p.write.childId !== row.child_id ||
    p.actorIndex !== index ||
    p.callId !== progress.callId ||
    p.costComplete !== true ||
    p.cost === null ||
    canonicalJson(p.result) !== canonicalJson(progress.result)
  )
    throw new Error('Success receipt conflicts with checkpoint');
  const action: ActorAction = {
    kind: 'success',
    actorIndex: index,
    callId: p.callId,
    result: p.result,
    cost: p.cost,
    costComplete: p.costComplete,
  };
  const receipt = findActorReceipt(db, p.write, action);
  if (
    !receipt ||
    !receipt.checkpoint.openTurn ||
    receipt.checkpoint.openTurn.ordinal !== turn.ordinal ||
    receipt.checkpoint.openTurn.phaseId !== turn.phaseId ||
    receipt.checkpoint.openTurn.visible !== turn.visible ||
    receipt.checkpoint.openTurn.roundIndex !== turn.roundIndex ||
    canonicalJson(receipt.checkpoint.openTurn.turn) !== canonicalJson(turn.turn) ||
    canonicalJson(receipt.checkpoint.openTurn.actors.map((a) => a.actorId)) !==
      canonicalJson(turn.actors.map((a) => a.actorId)) ||
    receipt.checkpoint.openTurn.actors[index]?.actorId !== actor.actorId
  )
    throw new Error('Success receipt turn mismatch');
  validateActorReplay(db, p.write, action, receipt, view.snapshot.provider, view.target);
}

function open(
  db: Database.Database,
  cp: ChildCheckpoint,
  action: Extract<TurnAction, { kind: 'openTurn' }>,
): void {
  if (
    cp.openTurn !== null ||
    action.machine.status !== 'running' ||
    !action.turn ||
    !validId(action.turn.phaseId) ||
    !action.turn.turn ||
    !validId(action.turn.turn.act) ||
    !Number.isSafeInteger(action.turn.ordinal) ||
    action.turn.ordinal < 0 ||
    typeof action.turn.visible !== 'boolean' ||
    !Array.isArray(action.turn.actors) ||
    action.turn.actors.length === 0 ||
    action.turn.actors.some((a) => !validId(a.actorId) || a.progress?.state !== 'pending')
  )
    throw new Error('Invalid new turn');
  const actors =
    typeof action.turn.turn.actor === 'string' ? [action.turn.turn.actor] : action.turn.turn.actor;
  if (
    !Array.isArray(actors) ||
    actors.length !== action.turn.actors.length ||
    actors.some((id, i) => id !== action.turn.actors[i].actorId)
  )
    throw new Error('Actor order mismatch');
  if (
    db
      .prepare('SELECT 1 FROM strict_calls WHERE child_id = ? AND turn_ordinal = ?')
      .get(cp.childId, action.turn.ordinal)
  )
    throw new Error('Turn ordinal already used');
  cp.openTurn = structuredClone(action.turn);
}

function transition(db: Database.Database, view: ActorView, action: TurnAction): ChildCheckpoint {
  const cp = structuredClone(view.target);
  if (cp.terminal !== null || cp.machine.status !== 'running')
    throw new Error('Child is not running');
  if (action.kind === 'openTurn') {
    open(db, cp, action);
  } else if (action.kind === 'checkpointTurn') {
    if (!cp.openTurn || action.machine.status !== 'running')
      throw new Error('No running open turn');
    if (!cp.openTurn.actors.length) throw new Error('Empty turn');
    cp.openTurn.actors.forEach((_, i) => verifySuccess(db, view, i));
    cp.openTurn = null;
  } else {
    if (
      !action.terminal ||
      !['completed', 'stopped', 'stopped_at_cap'].includes(action.terminal.status) ||
      action.machine.status !== action.terminal.status ||
      action.terminal.sentenza?.run_id !== cp.childId
    )
      throw new Error('Invalid child terminal');
    if (action.terminal.status === 'completed' && cp.openTurn)
      throw new Error('Completed child has an open turn');
    if (
      cp.openTurn?.actors.some(
        (a) => a.progress.state === 'dispatched' || a.progress.state === 'uncertain',
      ) ||
      db
        .prepare("SELECT 1 FROM strict_calls WHERE child_id = ? AND state != 'committed'")
        .get(cp.childId)
    )
      throw new Error('Ambiguous provider call');
    cp.openTurn?.actors.forEach((actor, i) => {
      if (actor.progress.state === 'succeeded') verifySuccess(db, view, i);
    });
    cp.terminal = structuredClone(action.terminal);
    // A stopped/capped child retains its partial open turn and actor results.
  }
  cp.machine = structuredClone(action.machine);
  return cp;
}

function apply(
  db: Database.Database,
  ctx: StrictWriteContext,
  write: Write,
  action: TurnAction,
  validator: StrictActorValidator,
): ChildCheckpoint {
  const view = readActorView(db, ctx, write);
  validateView(validator, db, view, { write, action }, 'before');
  const cp = transition(db, view, action);
  const checkpoint = saveActorCheckpoint(db, write.lease.rootId, cp);
  const updated = readActorView(db, ctx, { ...write, expectedRevision: checkpoint.revision });
  if (canonicalJson(updated.target) !== canonicalJson(checkpoint))
    throw new Error('Checkpoint write mismatch');
  validateView(validator, db, updated, { write, action, checkpoint }, 'after');
  return checkpoint;
}

/** No durable turn-operation receipts exist. Stale retries are rejected, not assumed identical. */
export function createStrictTurns(
  db: Database.Database,
  validator?: StrictActorValidator,
): StrictTurnOperations {
  if (!validator || typeof validator.validate !== 'function')
    throw new Error('Strict turn validator required');
  const trustedValidator = validator;
  function run(write: Write, action: TurnAction): ChildCheckpoint {
    if (!write?.lease || !action.machine) throw new Error('Invalid strict turn write');
    canonicalJson({ write, action });
    return withStrictWrite(db, { ...write.lease, ownerPid: process.pid }, (ctx) =>
      apply(db, ctx, write, action, trustedValidator),
    );
  }
  return {
    openTurn: (write, machine, turn) => run(write, { kind: 'openTurn', machine, turn }),
    checkpointTurn: (write, machine) => run(write, { kind: 'checkpointTurn', machine }),
    finishChild: (write, machine, terminal) =>
      run(write, { kind: 'finishChild', machine, terminal }),
    readTranscript: (childId) =>
      listEngineTranscriptRows(db, childId).map((r) => ({
        ...r,
        is_ai_generated: r.is_ai_generated === 1,
      })),
    readCostEvents: (childId) =>
      listCostEventRows(db, childId).map((r) => ({
        timestamp: r.timestamp,
        provider: r.provider,
        model: r.model,
        cost_usd: r.cost_usd,
        input_tokens: r.input_tokens ?? undefined,
        output_tokens: r.output_tokens ?? undefined,
        total_tokens: r.total_tokens ?? undefined,
      })),
  };
}
