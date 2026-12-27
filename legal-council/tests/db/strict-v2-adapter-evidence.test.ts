import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { adaptVerifiedStrictV2History } from '../../src/db/strict-v2-adapter-validated.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import {
  appendStrictV2Event,
  createStrictV2InitialHistory,
} from '../../src/db/strict-v2-journal.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import {
  advanceTurn,
  completeTurn,
  createMachineState,
  turnKey,
} from '../../src/engine/state-machine.js';
import { strictSentenza } from '../../src/engine/strict-worker-sentenza.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import { strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import { strictV2InitialFixture } from './strict-v2-accepted-fixture.js';

const binding = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};

function terminalFixture(
  path = ':memory:',
  mode: 'stopped' | 'completed' = 'stopped',
  parts = false,
): Database.Database {
  const { db, input } = strictV2InitialFixture(path);
  const { snapshot } = input;
  snapshot.run.root.n_runs = 2;
  snapshot.run.children[0].n_runs = 2;
  snapshot.run.children.push({ ...snapshot.run.children[0], id: 'other' });
  const initial = structuredClone(input.checkpoints[0]);
  initial.childId = 'other';
  input.checkpoints.push(initial);
  db.prepare(
    "INSERT INTO runs (id, case_id, parent_run_id, status, cost_cap_usd) VALUES ('other', 'case', 'root', 'running', 2)",
  ).run();
  strictV2Write(db, () => createStrictV2InitialHistory(db, input));
  const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
  const writes = strictV2WorkerWrites({
    db,
    generation: 1,
    processIdentity: owner.processIdentity,
    handshakeNonceId: owner.handshakeId,
  });
  const machine = createMachineState(snapshot.run.procedure, snapshot.run.root.profile, []);
  machine.status = 'running';
  let revision = 1;
  if (mode === 'completed') {
    const turn = advanceTurn(machine);
    if (!turn) throw new Error('Missing turn');
    const write = (expectedRevision: number) => ({
      lease: { rootId: 'root', epoch: 1 },
      childId: 'other',
      expectedRevision,
    });
    writes.openTurn(
      owner,
      write(revision++),
      save(machine, 1),
      openStrictTurn(turn, () => 1),
    );
    writes.dispatchActor(owner, write(revision++), 0, 'call');
    writes.actorSucceeded(
      owner,
      write(revision++),
      0,
      'call',
      { content: 'answer', actType: 'written', isAiGenerated: true },
      {
        id: 'call',
        runId: 'other',
        provider: 'openai',
        model: 'm',
        costUsd: 0.000001,
        inputTokens: 1,
        outputTokens: 0,
      },
      true,
    );
    completeTurn(
      machine,
      turn.phase.id,
      turnKey(turn.turn.act, turn.roundIndex ?? undefined),
      'answer',
    );
    writes.checkpointTurn(owner, write(revision++), save(machine, 1));
    if (advanceTurn(machine) !== null) throw new Error('Unexpected turn');
  } else machine.status = 'stopped';
  const sentenza = strictSentenza(machine, 'other');
  if (parts) {
    sentenza.penal_part = { normalized: 'penal', dispositivo: 'penal\n⚖️' };
    sentenza.civil_part = { normalized: 'civil', statuizioni: 'civil\u0000text' };
  }
  writes.finishChild(
    owner,
    { lease: { rootId: 'root', epoch: 1 }, childId: 'other', expectedRevision: revision },
    save(machine, mode === 'completed' ? 1 : 0),
    { status: mode, sentenza },
  );
  strictV2Write(db, () => {
    const base = {
      rootId: 'root',
      generation: 1,
      workerPid: process.pid,
      processIdentity: owner.processIdentity,
      handshakeNonceId: owner.handshakeId,
      createdAt: 'later',
    };
    appendStrictV2Event(
      db,
      { ...base, operationId: 'drain', kind: 'drain', arguments: { state: 'drained' } },
      null,
    );
    appendStrictV2Event(db, { ...base, operationId: 'error', kind: 'error', arguments: {} }, null);
    db.exec(
      "UPDATE strict_v2_attempts SET state = 'draining'; UPDATE strict_v2_attempts SET state = 'drained', ended_at = 'later'; UPDATE runs SET status = 'errored' WHERE id = 'root'",
    );
  });
  return db;
}

function validation(db: Database.Database): boolean {
  try {
    return validateStrictV2History(adaptVerifiedStrictV2History(db, 'root'), binding).ok;
  } catch {
    return false;
  }
}

function changeArguments(db: Database.Database, operation: string, args: unknown): void {
  const row = db
    .prepare('SELECT arguments_bytes FROM strict_v2_journal WHERE operation_type = ?')
    .get(operation) as { arguments_bytes: Buffer };
  const envelope = JSON.parse(row.arguments_bytes.toString()) as Record<string, unknown>;
  envelope.arguments = args;
  const bytes = strictV2Encode(envelope);
  db.exec(
    'DROP TRIGGER strict_v2_journal_no_update; DROP TRIGGER strict_v2_operation_receipts_no_update',
  );
  db.prepare(
    'UPDATE strict_v2_journal SET arguments_bytes = ?, arguments_sha256 = ? WHERE operation_type = ?',
  ).run(Buffer.from(bytes.json), bytes.sha256, operation);
  db.prepare(
    'UPDATE strict_v2_operation_receipts SET arguments_bytes = ?, arguments_sha256 = ? WHERE kind = ?',
  ).run(Buffer.from(bytes.json), bytes.sha256, operation);
}

describe('verified strict v2 terminal evidence', () => {
  it('projects exact optional parts from durable evidence but does not authorize semantic replay', () => {
    const db = terminalFixture(':memory:', 'stopped', true);
    try {
      const history = adaptVerifiedStrictV2History(db, 'root');
      expect(history.outcomes[0]).toMatchObject({
        penal_part: { normalized: 'penal', dispositivo: 'penal\n⚖️' },
        civil_part: { normalized: 'civil', statuizioni: 'civil\u0000text' },
      });
      expect(validateStrictV2History(history, binding).ok).toBe(false);
      db.exec(
        `UPDATE run_outcomes SET penal_outcome_json = '{"normalized":"penal","dispositivo":"penal\\n⚖️","strict_v2_civil_part":{"normalized":"altered","statuizioni":"civil\\u0000text"}}'`,
      );
      expect(() => adaptVerifiedStrictV2History(db, 'root')).toThrow();
    } finally {
      db.close();
    }
  });

  it('replays a persisted finished child after reopening without authorizing admission', () => {
    const dir = mkdtempSync(join(tmpdir(), 'strict-v2-terminal-'));
    const path = join(dir, 'history.db');
    const db = terminalFixture(path);
    try {
      db.close();
      const reopened = new Database(path);
      try {
        const history = adaptVerifiedStrictV2History(reopened, 'root');
        expect(validateStrictV2History(history, binding).ok).toBe(true);
        expect(history.children.find((child) => child.childId === 'other')?.terminal).toBe(true);
        expect(history.outcomes).toHaveLength(1);
      } finally {
        reopened.close();
      }
    } finally {
      if (db.open) db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('replays a completed child with independently recorded spend', () => {
    const db = terminalFixture(':memory:', 'completed');
    try {
      const history = adaptVerifiedStrictV2History(db, 'root');
      const result = validateStrictV2History(history, binding);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.spendUsd).toBe(0.000001);
      expect(history.outcomes[0].run_id).toBe('other');
      expect(
        db.prepare('SELECT total_spend_usd FROM run_outcomes WHERE id = ?').pluck().get('other'),
      ).toBe(0.000001);
      db.exec('UPDATE run_outcomes SET total_spend_usd = 0');
      expect(() => adaptVerifiedStrictV2History(db, 'root')).toThrow();
    } finally {
      db.close();
    }
  });

  it.each([
    ['missing outcome', 'DELETE FROM run_outcomes'],
    ['extra outcome', "INSERT INTO run_outcomes (id, run_id) VALUES ('extra', 'root')"],
    ['wrong identity', "UPDATE run_outcomes SET id = 'different'"],
    ['wrong child', "UPDATE run_outcomes SET run_id = 'child'"],
    ['changed text', "UPDATE run_outcomes SET dispositivo = 'altered'"],
    ['changed classification', "UPDATE run_outcomes SET normalized_outcome = 'favourable'"],
    ['unproven spend', 'UPDATE run_outcomes SET total_spend_usd = 1'],
    ['malformed penal payload', "UPDATE run_outcomes SET penal_outcome_json = 'not json'"],
    ['unverified penal payload', `UPDATE run_outcomes SET penal_outcome_json = '{}'`],
    ['empty timestamp', "UPDATE run_outcomes SET generated_at = ''"],
  ])('rejects %s', (_label, sql) => {
    const db = terminalFixture();
    try {
      expect(validation(db)).toBe(true);
      db.exec(sql);
      expect(() => adaptVerifiedStrictV2History(db, 'root')).toThrow();
      expect(validation(db)).toBe(false);
    } finally {
      db.close();
    }
  });

  it.each([
    ['launch', { snapshotSha256: 'wrong' }],
    ['launch', { snapshotSha256: 'wrong', extra: true }],
    ['finish', { status: 'stopped', extra: true }],
    ['finish', { status: 'completed' }],
    ['drain', {}],
    ['drain', { state: 'drained', ignored: true }],
    ['error', { ignored: true }],
  ])('rejects inconsistent %s envelope arguments', (operation, args) => {
    const db = terminalFixture();
    try {
      expect(validation(db)).toBe(true);
      changeArguments(db, operation, args);
      expect(() => adaptVerifiedStrictV2History(db, 'root')).toThrow();
      expect(validation(db)).toBe(false);
    } finally {
      db.close();
    }
  });

  it.each([{ turnAct: 'other' }, { turnAct: 'plea', extra: true }])(
    'rejects an inconsistent open envelope',
    (args) => {
      const db = terminalFixture(':memory:', 'completed');
      try {
        expect(validation(db)).toBe(true);
        changeArguments(db, 'open', args);
        expect(() => adaptVerifiedStrictV2History(db, 'root')).toThrow();
      } finally {
        db.close();
      }
    },
  );
});
