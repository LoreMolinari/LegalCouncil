import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { applyMigrations } from '../../src/db/migrations.js';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-history.js';
import type { ChildCheckpoint } from '../../src/types/run-store.js';
import type { StrictV2Snapshot } from '../../src/types/strict-v2-history.js';

function fixture() {
  const db = new Database(':memory:');
  prepareStrictV2Writer(db);
  applyMigrations(db);
  const profile = {
    fidelity: 'full' as const,
    medium: 'written' as const,
    judge_role: 'active' as const,
    evidence_contest: false,
    length: 'standard' as const,
  };
  const root = {
    id: 'root',
    case_id: 'case',
    procedure_id: 'p',
    procedure_version: 1,
    n_runs: 1,
    profile,
    axes: [],
    name: '',
    cost_estimate_usd: 1,
    cost_cap_usd: 2,
    status: 'running' as const,
    started_at: 'start',
    completed_at: null,
    total_spend_usd: 0,
  };
  const pricing = { version: 'token-v1' as const, inputUsdPerMillion: 1, outputUsdPerMillion: 1 };
  const snapshot: StrictV2Snapshot = {
    protocol: 2,
    origin: 'strict-initial-launch',
    engineRevision: 'strict-worker-v1',
    pricing,
    run: {
      version: 1,
      engineRevision: 'strict-worker-v1',
      root,
      children: [{ ...root, id: 'root-1' }],
      procedure: {
        id: 'p',
        version: 1,
        label_it: 'p',
        roles: [],
        phases: [],
        outcome: { raw: 'x' },
      },
      dossier: { id: 'd', case_id: 'case', facts: '', issues: '', timeline: '', finalized: true },
      provider: {
        provider: 'openai',
        baseUrl: 'https://example.test',
        model: 'm',
        maxTokens: 1,
        maxTokensField: 'max_tokens',
        temperature: null,
        stream: false,
        streamUsage: false,
        timeoutMs: 100,
        extraBody: {},
        credentialScope: 'scope',
      },
      pricing,
    },
  };
  const initial: ChildCheckpoint[] = [
    {
      version: 1,
      childId: 'root-1',
      revision: 1,
      openTurn: null,
      terminal: null,
      machine: {
        position: { phaseIndex: 0, turnIndex: 0, roundIndex: 0 },
        status: 'running',
        turnResults: {},
        phaseSummary: [],
        error: null,
        turnsTaken: 0,
      },
    },
  ];
  db.exec(
    "INSERT INTO cases (id, procedure_type, role, proceeding_start_date) VALUES ('case', 'civil', 'a', '2025-01-01')",
  );
  const insert = db.prepare(`INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs,
    axes_json, status, started_at, profile_json, cost_estimate_usd, cost_cap_usd, parent_run_id, owner_pid)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const r of [root, ...snapshot.run.children])
    insert.run(
      r.id,
      r.case_id,
      r.procedure_id,
      String(r.procedure_version),
      r.n_runs,
      JSON.stringify(r.axes),
      r.status,
      r.started_at,
      JSON.stringify(r.profile),
      r.cost_estimate_usd,
      r.cost_cap_usd,
      r.id === root.id ? null : root.id,
      r.id === root.id ? process.pid : null,
    );
  return {
    db,
    snapshot,
    initial,
    owner: { pid: process.pid, processIdentity: 'identity', handshakeId: 'nonce' },
  };
}

function evidenceCounts(db: Database.Database): number[] {
  return [
    'strict_v2_roots',
    'strict_v2_attempts',
    'strict_v2_checkpoints',
    'strict_v2_journal',
    'strict_v2_operation_receipts',
  ].map(
    (table) =>
      (db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count,
  );
}

describe('strict v2 initial history transaction', () => {
  it('validates and publishes the complete initial evidence in one transaction', () => {
    const { db, snapshot, initial, owner } = fixture();
    try {
      strictV2Write(db, () =>
        createStrictV2InitialHistory(db, snapshot, initial, owner, (input) => {
          expect(input.mode).toBe('initial');
          expect(input.view.children).toEqual(initial);
          return true;
        }),
      );
      expect(evidenceCounts(db)).toEqual([1, 1, 1, 1, 1]);
    } finally {
      db.close();
    }
  });

  it('passes a detached, deeply frozen view to the validator', () => {
    const { db, snapshot, initial, owner } = fixture();
    try {
      strictV2Write(db, () =>
        createStrictV2InitialHistory(db, snapshot, initial, owner, (input) => {
          expect(input.view.snapshot).not.toBe(snapshot.run);
          expect(input.view.children).not.toBe(initial);
          expect(Object.isFrozen(input.view.snapshot.root.profile)).toBe(true);
          expect(Object.isFrozen(input.view.children[0].machine.position)).toBe(true);
          expect(() => {
            Object.assign(input.view.snapshot.root.profile, { fidelity: 'reduced' });
          }).toThrow();
          return true;
        }),
      );
      expect(snapshot.run.root.profile.fidelity).toBe('full');
      expect(evidenceCounts(db)).toEqual([1, 1, 1, 1, 1]);
    } finally {
      db.close();
    }
  });

  it('rejects inconsistent hierarchy and checkpoints before publishing evidence', () => {
    for (const mutation of ['hierarchy', 'checkpoint'] as const) {
      const { db, snapshot, initial, owner } = fixture();
      try {
        if (mutation === 'hierarchy')
          db.prepare("UPDATE runs SET cost_cap_usd = 1 WHERE id = 'root-1'").run();
        else initial[0].revision = 2;
        const validator = vi.fn(() => true as const);
        strictV2Write(db, () => {
          expect(() =>
            createStrictV2InitialHistory(db, snapshot, initial, owner, validator),
          ).toThrow('Invalid strict snapshot or history');
        });
        expect(validator).not.toHaveBeenCalled();
        expect(evidenceCounts(db)).toEqual([0, 0, 0, 0, 0]);
      } finally {
        db.close();
      }
    }
  });

  it('rolls back every publication when a caught journal insertion fails', () => {
    const { db, snapshot, initial, owner } = fixture();
    try {
      db.exec(
        "CREATE TRIGGER reject_launch BEFORE INSERT ON strict_v2_journal BEGIN SELECT RAISE(ABORT, 'injected failure'); END",
      );
      strictV2Write(db, () => {
        expect(() =>
          createStrictV2InitialHistory(db, snapshot, initial, owner, () => true),
        ).toThrow('injected failure');
      });
      expect(evidenceCounts(db)).toEqual([0, 0, 0, 0, 0]);
    } finally {
      db.close();
    }
  });

  it('rejects an invalid owner before persisting anything', () => {
    const { db, snapshot, initial, owner } = fixture();
    try {
      strictV2Write(db, () => {
        expect(() =>
          createStrictV2InitialHistory(db, snapshot, initial, { ...owner, pid: -1 }, () => true),
        ).toThrow();
      });
      expect(evidenceCounts(db)).toEqual([0, 0, 0, 0, 0]);
    } finally {
      db.close();
    }
  });
});
