import type Database from 'better-sqlite3';
import type { ActorResult, ChildCheckpoint, CostRecord, OpenTurn } from '../types/run-store.js';
import { canonicalJson, canonicalJsonSha256 } from './strict-integrity.js';
import { natural, validId } from './strict-actors-view.js';
import type { ActorAction, ActorReply } from './strict-actors-receipts.js';

export function actorTurn(cp: ChildCheckpoint, index: number): OpenTurn {
  const turn = cp.openTurn;
  if (
    cp.terminal !== null ||
    cp.machine?.status !== 'running' ||
    !turn ||
    !natural(turn.ordinal) ||
    !validId(turn.phaseId) ||
    !turn.turn ||
    !validId(turn.turn.act) ||
    typeof turn.visible !== 'boolean' ||
    !Array.isArray(turn.actors) ||
    turn.actors.length === 0 ||
    !natural(index) ||
    index >= turn.actors.length
  )
    throw new Error('Invalid actor turn');
  const actors = typeof turn.turn.actor === 'string' ? [turn.turn.actor] : turn.turn.actor;
  if (
    !Array.isArray(actors) ||
    actors.length !== turn.actors.length ||
    actors.some((id, i) => !validId(id) || turn.actors[i]?.actorId !== id)
  )
    throw new Error('Actor order mismatch');
  for (let i = 0; i < turn.actors.length; i++) {
    const progress = turn.actors[i]?.progress;
    if (
      !progress ||
      (i < index && (progress.state !== 'succeeded' || progress.costComplete !== true)) ||
      (i > index && progress.state !== 'pending')
    )
      throw new Error('Invalid actor order');
  }
  return turn;
}

export function validCost(
  cost: CostRecord | null,
  childId: string,
  provider: string,
  model: string,
): void {
  if (cost === null) return;
  const token = (n: unknown): boolean => n === undefined || natural(n);
  if (
    !cost ||
    !validId(cost.id) ||
    cost.runId !== childId ||
    cost.provider !== provider ||
    cost.model !== model ||
    typeof cost.costUsd !== 'number' ||
    !Number.isFinite(cost.costUsd) ||
    cost.costUsd < 0 ||
    !token(cost.inputTokens) ||
    !token(cost.outputTokens) ||
    !Number.isSafeInteger((cost.inputTokens ?? 0) + (cost.outputTokens ?? 0))
  )
    throw new Error('Invalid strict cost');
}

export function validateRecordedTranscript(
  db: Database.Database,
  action: Exclude<ActorAction, { kind: 'dispatch' }>,
  reply: ActorReply,
  turn: OpenTurn,
): void {
  const actor = turn.actors[action.actorIndex];
  const saved = db
    .prepare(
      `SELECT id, run_id, sequence_number, actor, act_type, content, is_ai_generated,
    phase_id, turn_act, timestamp, created_at FROM transcripts WHERE id = ?`,
    )
    .get(`strict:${action.callId}`);
  const entry = reply.transcript;
  if (action.kind === 'success' && turn.visible) {
    if (
      !entry ||
      entry.id !== `strict:${action.callId}` ||
      entry.run_id !== reply.checkpoint.childId ||
      entry.actor !== actor.actorId ||
      entry.act_type !== action.result.actType ||
      entry.content !== action.result.content ||
      entry.is_ai_generated !== action.result.isAiGenerated ||
      entry.phase_id !== turn.phaseId ||
      entry.turn_act !== turn.turn.act ||
      !Number.isSafeInteger(entry.sequence_number) ||
      entry.sequence_number < 1 ||
      !validId(entry.timestamp) ||
      !saved ||
      canonicalJson(saved) !==
        canonicalJson({
          ...entry,
          is_ai_generated: entry.is_ai_generated ? 1 : 0,
          created_at: entry.timestamp,
        })
    )
      throw new Error('Receipt transcript publication mismatch');
  } else if (entry !== null || saved) throw new Error('Unexpected receipt transcript');
}

export function validResult(result: ActorResult): void {
  if (
    !result ||
    typeof result.content !== 'string' ||
    typeof result.isAiGenerated !== 'boolean' ||
    !['written', 'oral', 'ruling'].includes(result.actType)
  )
    throw new Error('Invalid actor result');
}

export function insertActorCost(db: Database.Database, event: CostRecord, timestamp: string): void {
  const input = event.inputTokens ?? null;
  const output = event.outputTokens ?? null;
  const total = (input ?? 0) + (output ?? 0);
  const inserted = db
    .prepare(
      `INSERT INTO cost_events
    (id, run_id, timestamp, provider, model, cost_usd, input_tokens, output_tokens, total_tokens)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      event.id,
      event.runId,
      timestamp,
      event.provider,
      event.model,
      event.costUsd,
      input,
      output,
      total,
    );
  if (inserted.changes !== 1) throw new Error('Cost insert failed');
  const row = db
    .prepare(
      `SELECT id, run_id, timestamp, provider, model, cost_usd,
    input_tokens, output_tokens, total_tokens FROM cost_events WHERE id = ?`,
    )
    .get(event.id);
  if (
    canonicalJson(row) !==
    canonicalJson({
      id: event.id,
      run_id: event.runId,
      timestamp,
      provider: event.provider,
      model: event.model,
      cost_usd: event.costUsd,
      input_tokens: input,
      output_tokens: output,
      total_tokens: total,
    })
  )
    throw new Error('Cost insert mismatch');
}

/** Check all recorded spend, including siblings, without overwriting or rounding it. */
export function validateSpend(db: Database.Database, rootId: string, extra: number): void {
  const rows = db
    .prepare(
      `SELECT cost_usd FROM cost_events WHERE run_id = ? OR run_id IN
    (SELECT id FROM runs WHERE parent_run_id = ?)`,
    )
    .all(rootId, rootId) as { cost_usd: unknown }[];
  let total = extra;
  for (const row of rows) {
    if (typeof row.cost_usd !== 'number' || !Number.isFinite(row.cost_usd) || row.cost_usd < 0)
      throw new Error('Invalid recorded cost');
    total += row.cost_usd;
    if (!Number.isFinite(total)) throw new Error('Invalid recorded cost');
  }
}

export function saveActorCheckpoint(
  db: Database.Database,
  rootId: string,
  cp: ChildCheckpoint,
): ChildCheckpoint {
  const next = structuredClone(cp);
  next.revision++;
  if (!Number.isSafeInteger(next.revision)) throw new Error('Checkpoint revision overflow');
  const changed = db
    .prepare(
      `UPDATE strict_checkpoints SET revision = ?, checkpoint_json = ?, checkpoint_sha256 = ?
    WHERE child_id = ? AND root_id = ? AND revision = ?`,
    )
    .run(
      next.revision,
      canonicalJson(next),
      canonicalJsonSha256(next),
      cp.childId,
      rootId,
      cp.revision,
    );
  if (changed.changes !== 1) throw new Error('Checkpoint write failed');
  return next;
}
