import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { createApiServer, type ApiServer } from '../../src/api/server.js';
import { setAppState } from '../../src/db/app-state.js';
import { closeDb, openDb } from '../../src/db/connection.js';
import { FINAL_SCHEMA_SQL, RETIRE_UNUSED_SCHEMA_SQL } from '../../src/db/final-schema.js';
import { applyMigrations, SCHEMA_VERSION } from '../../src/db/migrations.js';
import {
  loadStrictHistory,
  STRICT_RESUME_WORKER_FENCE,
} from '../../src/services/resume-service.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { bridgeStrictV2MockPrespawn } from '../../src/services/strict-v2-prespawn-bridge.js';
import { prepareStrictV2ReadyPreview } from '../../src/services/strict-v2-ready-preview.js';

const TOKEN = 'a'.repeat(64);
const HISTORICAL_TABLES = [
  'cases',
  'runs',
  'transcripts',
  'cost_events',
  'run_outcomes',
  'sentenze',
  'config',
  'disclaimer',
] as const;
const STRICT_TABLES = [
  'strict_v2_roots',
  'strict_v2_attempts',
  'strict_v2_checkpoints',
  'strict_v2_journal',
  'strict_v2_operation_receipts',
  'strict_v2_call_receipts',
  'strict_v2_resume_decisions',
  'strict_v2_generation_pricing_evidence',
] as const;

function historicalRows(db: Database.Database): unknown[] {
  return HISTORICAL_TABLES.map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all()]);
}

function strictCounts(db: Database.Database): unknown[] {
  return STRICT_TABLES.map((table) => [
    table,
    db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get(),
  ]);
}

function createVersion9File(path: string): void {
  const db = new Database(path);
  try {
    db.pragma('foreign_keys = ON');
    db.exec(FINAL_SCHEMA_SQL + RETIRE_UNUSED_SCHEMA_SQL);
    const record = db.prepare('INSERT INTO _migrations (version, checksum) VALUES (?, ?)');
    for (const [version, sql] of [
      [8, FINAL_SCHEMA_SQL],
      [9, RETIRE_UNUSED_SCHEMA_SQL],
    ] as const) {
      record.run(version, createHash('sha256').update(sql).digest('hex').slice(0, 16));
    }
    db.exec(`
      INSERT INTO cases (id, procedure_type, role, proceeding_start_date, name)
        VALUES ('case', 'civil', 'attore', '2024-01-01', 'Historical case');
      INSERT INTO runs
        (id, case_id, procedure_id, procedure_version, n_runs, status, cost_cap_usd, error_message)
        VALUES ('legacy', 'case', 'civil_ordinary', '1', 1, 'errored', 10, 'Historical failure');
      INSERT INTO runs
        (id, case_id, procedure_id, procedure_version, n_runs, status, parent_run_id, cost_cap_usd)
        VALUES ('legacy-1', 'case', 'civil_ordinary', '1', 1, 'errored', 'legacy', 10);
      INSERT INTO runs
        (id, case_id, procedure_id, procedure_version, n_runs, status, cost_cap_usd)
        VALUES ('finished', 'case', 'civil_ordinary', '1', 1, 'completed', 5);
      INSERT INTO transcripts
        (id, run_id, sequence_number, actor, act_type, content, is_ai_generated, timestamp)
        VALUES ('transcript', 'legacy-1', 1, 'Judge', 'ruling', 'Historical transcript', 1, '2024-01-02');
      INSERT INTO cost_events (id, run_id, timestamp, provider, model, cost_usd)
        VALUES ('root-cost', 'legacy', '2024-01-02', 'old-provider', 'old-model', 1.25),
               ('child-cost', 'legacy-1', '2024-01-02', 'old-provider', 'old-model', 2.5);
      INSERT INTO run_outcomes
        (id, run_id, procedure_id, dispositivo, normalized_outcome, total_spend_usd)
        VALUES ('legacy-1', 'legacy', 'civil_ordinary', 'Historical outcome', 'partial', 2.5);
      CREATE TABLE sentenze (id TEXT PRIMARY KEY, content TEXT);
      CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE disclaimer (id TEXT PRIMARY KEY, content TEXT);
      INSERT INTO sentenze VALUES ('old-ruling', 'Retained ruling');
      INSERT INTO config VALUES ('old-setting', 'Retained setting');
      INSERT INTO disclaimer VALUES ('old-disclaimer', 'Retained disclaimer');
    `);
  } finally {
    db.close();
  }
}

describe('legacy run migration and disabled resume', () => {
  it('preserves historical runs and refuses preview and admission after reopening a v9 file', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'legal-council-legacy-v9-'));
    const path = join(directory, 'legacy.db');
    let server: ApiServer | undefined;
    try {
      createVersion9File(path);
      const beforeDb = new Database(path, { readonly: true, fileMustExist: true });
      let before: unknown[];
      let markers: unknown[];
      try {
        before = historicalRows(beforeDb);
        markers = beforeDb.prepare('SELECT * FROM _migrations ORDER BY version').all();
        expect(beforeDb.prepare('SELECT version FROM _migrations ORDER BY version').all()).toEqual([
          { version: 8 },
          { version: 9 },
        ]);
        expect(
          beforeDb
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'strict_v2_%'",
            )
            .all(),
        ).toEqual([]);
      } finally {
        beforeDb.close();
      }

      let db = openDb({ path });
      expect(historicalRows(db)).toEqual(before);
      expect(
        db.prepare('SELECT * FROM _migrations WHERE version <= 9 ORDER BY version').all(),
      ).toEqual(markers);
      expect(db.prepare('SELECT version FROM _migrations ORDER BY version').all()).toEqual([
        { version: 8 },
        { version: 9 },
        { version: 10 },
        { version: 11 },
        { version: 12 },
        { version: 13 },
        { version: 14 },
        { version: 15 },
        { version: 16 },
        { version: 17 },
        { version: 18 },
        { version: 19 },
      ]);
      expect(applyMigrations(db)).toMatchObject({ applied: false, version: SCHEMA_VERSION });
      expect(db.pragma('foreign_key_check')).toEqual([]);
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(loadStrictHistory(db, 'legacy')).toBeNull();
      const emptyStrictTables = STRICT_TABLES.map((table) => [table, { count: 0 }]);
      expect(strictCounts(db)).toEqual(emptyStrictTables);
      closeDb();

      db = openDb({ path });
      expect(historicalRows(db)).toEqual(before);
      expect(STRICT_RESUME_WORKER_FENCE).toBe(false);
      vi.stubEnv('LC_CONFIG_DEFAULT_PROVIDER', undefined);
      setAppState(db, 'config.default_provider', 'mock');
      const registry = new LaunchRegistry();
      const internalPreview = await prepareStrictV2ReadyPreview(db, 'legacy');
      expect(internalPreview).toMatchObject({
        eligible: false,
        admissionAllowed: false,
        replayValid: false,
        cleanBoundary: false,
        compatible: false,
      });
      expect(() =>
        bridgeStrictV2MockPrespawn(db, registry, {
          version: 2,
          rootId: 'legacy',
          requestId: 'legacy-internal-request',
          previewToken: internalPreview.previewToken,
          approvedCapUsd: 10,
          confirmCost: true,
          acknowledgeUncertainCharges: true,
        }),
      ).toThrow();
      expect(registry.has('legacy')).toBe(false);
      expect(historicalRows(db)).toEqual(before);
      expect(strictCounts(db)).toEqual(emptyStrictTables);
      server = createApiServer({ db, token: TOKEN, logger: () => {} });
      const { url } = await server.listen(0, '127.0.0.1');
      const request = async <Body>(route: string, options: RequestInit = {}) => {
        const response = await fetch(`${url}/api/v1${route}`, {
          ...options,
          headers: { Authorization: `Bearer ${TOKEN}`, ...options.headers },
        });
        return { status: response.status, body: (await response.json()) as Body };
      };

      const listing = await request<{ runs: unknown[] }>('/cases/case/runs');
      expect(listing.status).toBe(200);
      expect(listing.body.runs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'legacy',
            status: 'errored',
            error_message: 'Historical failure',
            spend_usd: 3.75,
          }),
          expect.objectContaining({ id: 'finished', status: 'completed' }),
        ]),
      );
      expect(listing.body.runs).toHaveLength(2);
      const transcript = await request<{ entries: unknown[] }>('/runs/legacy/transcript');
      expect(transcript.status).toBe(200);
      expect(transcript.body.entries).toEqual([
        expect.objectContaining({
          id: 'transcript',
          run_id: 'legacy-1',
          content: 'Historical transcript',
        }),
      ]);
      const results = await request<{ results: { outcomes: unknown[] } }>('/runs/legacy/results');
      expect(results.status).toBe(200);
      expect(results.body.results.outcomes).toEqual([
        expect.objectContaining({ id: 'legacy-1', dispositivo: 'Historical outcome' }),
      ]);

      const preview = await request('/runs/legacy/resume-preview');
      expect(preview.status).toBe(404);
      for (const runId of ['legacy-1', 'finished']) {
        const other = await request(`/runs/${runId}/resume-preview`);
        expect(other.status).toBe(404);
      }
      expect(
        (
          await request('/runs/legacy/resume', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          })
        ).status,
      ).toBe(404);
      expect(historicalRows(db)).toEqual(before);
      expect(strictCounts(db)).toEqual(emptyStrictTables);
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      await server?.close();
      vi.unstubAllEnvs();
      closeDb();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
