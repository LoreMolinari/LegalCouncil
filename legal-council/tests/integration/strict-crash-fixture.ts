import Database from 'better-sqlite3';
import { applyMigrations } from '../../src/db/migrations.js';
import { applyStrictSchemaV1 } from '../../src/db/strict-schema.js';
import { canonicalJson, canonicalJsonSha256 } from '../../src/db/strict-integrity.js';
import type { Write } from '../../src/types/run-store.js';

// Deliberately minimal, manually seeded fixture: this is not a strict launch integration test.
export function seedActorDatabase(path: string, ownerPid: number): Database.Database {
  const db = new Database(path);
  db.pragma('foreign_keys = ON');
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
  applyMigrations(db);
  db.transaction(() => applyStrictSchemaV1(db))();
  db.exec(`INSERT INTO cases (id, procedure_type, role, proceeding_start_date) VALUES ('case', 'civil', 'attore', '2025-01-01');
    INSERT INTO runs (id, case_id, status, parent_run_id, cost_cap_usd, owner_pid) VALUES
    ('root', 'case', 'running', NULL, 10, ${ownerPid}), ('child', 'case', 'running', 'root', 10, NULL)`);
  const snapshot = {
    version: 1,
    root: { id: 'root', case_id: 'case', cost_cap_usd: 10 },
    children: [{ id: 'child', case_id: 'case' }],
    provider: { provider: 'openai', model: 'model' },
  };
  const checkpoint = {
    version: 1,
    childId: 'child',
    revision: 1,
    machine: {
      status: 'running',
      position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
      turnResults: {},
      phaseSummary: [],
      error: null,
      turnsTaken: 1,
    },
    terminal: null,
    openTurn: {
      ordinal: 1,
      phaseId: 'phase',
      turn: { actor: ['lawyer', 'judge'], act: 'plea' },
      roundIndex: null,
      visible: true,
      actors: [
        { actorId: 'lawyer', progress: { state: 'pending' } },
        { actorId: 'judge', progress: { state: 'pending' } },
      ],
    },
  };
  db.prepare('INSERT INTO strict_runs VALUES (?, 1, ?, ?, 0)').run(
    'root',
    canonicalJson(snapshot),
    canonicalJsonSha256(snapshot),
  );
  db.prepare("INSERT INTO strict_attempts VALUES ('root', 1, ?, 'active', 'start', NULL)").run(
    ownerPid,
  );
  db.prepare('INSERT INTO strict_checkpoints VALUES (?, ?, 1, 1, ?, ?)').run(
    'child',
    'root',
    canonicalJson(checkpoint),
    canonicalJsonSha256(checkpoint),
  );
  return db;
}

export const actorWrite = (revision: number, epoch = 1): Write => ({
  lease: { rootId: 'root', epoch },
  childId: 'child',
  expectedRevision: revision,
});
export const actorResult = { content: 'answer', actType: 'oral' as const, isAiGenerated: true };
export const actorCost = {
  id: 'call',
  runId: 'child',
  provider: 'openai',
  model: 'model',
  costUsd: 0.5,
};
