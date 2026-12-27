import type Database from 'better-sqlite3';
import type {
  ChildCheckpoint,
  ChildTerminal,
  MachineCheckpoint,
  Write,
} from '../types/run-store.js';
import type { StrictV2Snapshot } from '../types/strict-v2-history.js';
import { canonicalJson, decodeCanonicalBlob } from './strict-v2-canonical.js';
import { assertStrictV2Transaction } from './strict-v2-connection.js';
import { encodeStrictV2OutcomeParts } from './strict-v2-outcome-projection.js';

function invalid(): never {
  throw new Error('Invalid strict v2 worker outcome');
}

function procedureForChild(db: Database.Database, rootId: string, childId: string): string {
  const root = db
    .prepare(
      `SELECT s.snapshot_bytes, s.snapshot_sha256, r.case_id, r.parent_run_id, r.status
       FROM strict_v2_roots s JOIN runs r ON r.id = s.root_id WHERE s.root_id = ?`,
    )
    .get(rootId) as
    | {
        snapshot_bytes: Buffer;
        snapshot_sha256: string;
        case_id: string;
        parent_run_id: string | null;
        status: string;
      }
    | undefined;
  const child = db
    .prepare('SELECT case_id, parent_run_id, status FROM runs WHERE id = ?')
    .get(childId) as { case_id: string; parent_run_id: string | null; status: string } | undefined;
  if (
    !root ||
    !child ||
    root.parent_run_id !== null ||
    root.status !== 'running' ||
    child.parent_run_id !== rootId ||
    child.case_id !== root.case_id ||
    child.status !== 'running'
  )
    invalid();
  const snapshot = decodeCanonicalBlob(
    root.snapshot_bytes,
    root.snapshot_sha256,
  ) as StrictV2Snapshot;
  const run = snapshot?.run;
  if (
    snapshot?.protocol !== 2 ||
    run?.root?.id !== rootId ||
    run.root.case_id !== root.case_id ||
    !Array.isArray(run.children) ||
    run.children.filter((entry) => entry?.id === childId && entry.case_id === root.case_id)
      .length !== 1 ||
    typeof run.procedure?.id !== 'string' ||
    !run.procedure.id
  )
    invalid();
  return run.procedure.id;
}

function expectedStoppedMachine(
  checkpoint: ChildCheckpoint,
  status: ChildTerminal['status'],
): MachineCheckpoint {
  const expectedMachine = {
    ...checkpoint.machine,
    status,
    turnResults: structuredClone(checkpoint.machine.turnResults),
  };
  const turn = checkpoint.openTurn;
  if (turn?.visible) {
    const contents = turn.actors.flatMap(({ progress }) =>
      progress.state === 'succeeded' ? [progress.result.content] : [],
    );
    if (contents.length) {
      expectedMachine.turnResults[turn.phaseId] ??= {};
      const key =
        turn.roundIndex === null ? turn.turn.act : `${turn.turn.act}#${turn.roundIndex + 1}`;
      expectedMachine.turnResults[turn.phaseId][key] = contents.join('\n\n');
    }
  }
  return expectedMachine;
}

function validateOutcome(
  childId: string,
  procedureId: string,
  checkpoint: ChildCheckpoint,
  machine: MachineCheckpoint,
  terminal: ChildTerminal,
): void {
  const sentenza = terminal?.sentenza;
  if (
    !sentenza ||
    !['completed', 'stopped', 'stopped_at_cap'].includes(terminal.status) ||
    machine?.status !== terminal.status ||
    machine.error !== null ||
    sentenza.run_id !== childId ||
    sentenza.procedure_id !== procedureId ||
    sentenza.labelled_simulata !== true ||
    !['favourable', 'partial', 'unfavourable'].includes(sentenza.normalized_outcome) ||
    (terminal.status !== 'completed' && sentenza.normalized_outcome !== 'partial') ||
    !['fatti', 'diritto', 'motivazione', 'dispositivo'].every(
      (key) => typeof sentenza[key as keyof typeof sentenza] === 'string',
    ) ||
    (terminal.status !== 'completed' &&
      canonicalJson(machine) !==
        canonicalJson(expectedStoppedMachine(checkpoint, terminal.status))) ||
    Object.keys(sentenza).sort().join(',') !==
      [
        'diritto',
        'dispositivo',
        'fatti',
        'labelled_simulata',
        'motivazione',
        'normalized_outcome',
        'procedure_id',
        'run_id',
        ...(Object.hasOwn(sentenza, 'penal_part') ? ['penal_part'] : []),
        ...(Object.hasOwn(sentenza, 'civil_part') ? ['civil_part'] : []),
      ]
        .sort()
        .join(',') ||
    checkpoint.machine.status !== 'running' ||
    (terminal.status === 'completed' && checkpoint.openTurn !== null) ||
    checkpoint.openTurn?.actors.some(
      ({ progress }) =>
        progress.state === 'dispatched' ||
        progress.state === 'uncertain' ||
        (progress.state === 'succeeded' && !progress.costComplete),
    )
  )
    invalid();
  encodeStrictV2OutcomeParts(sentenza);
}

function childSpend(db: Database.Database, childId: string): number {
  if (
    db
      .prepare('SELECT 1 FROM run_outcomes WHERE id = ? OR run_id = ? LIMIT 1')
      .get(childId, childId)
  )
    invalid();
  const costs = db
    .prepare('SELECT cost_usd FROM cost_events WHERE run_id = ? ORDER BY rowid')
    .all(childId) as { cost_usd: unknown }[];
  let spend = 0;
  for (const { cost_usd: cost } of costs) {
    if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) invalid();
    spend += cost;
    if (!Number.isFinite(spend)) invalid();
  }
  return spend;
}

export function publishStrictV2WorkerOutcome(
  db: Database.Database,
  write: Write,
  checkpoint: ChildCheckpoint,
  machine: MachineCheckpoint,
  terminal: ChildTerminal,
): void {
  assertStrictV2Transaction(db);
  const rootId = write.lease.rootId;
  const childId = write.childId;
  const procedureId = procedureForChild(db, rootId, childId);
  validateOutcome(childId, procedureId, checkpoint, machine, terminal);
  const spend = childSpend(db, childId);
  const sentenza = terminal.sentenza;
  db.prepare(
    `INSERT INTO run_outcomes
      (id, run_id, procedure_id, fatti, diritto, motivazione, dispositivo,
       normalized_outcome, penal_outcome_json, total_spend_usd, generated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    childId,
    rootId,
    sentenza.procedure_id,
    sentenza.fatti,
    sentenza.diritto,
    sentenza.motivazione,
    sentenza.dispositivo,
    sentenza.normalized_outcome,
    encodeStrictV2OutcomeParts(sentenza),
    spend,
    new Date().toISOString(),
  );
}
