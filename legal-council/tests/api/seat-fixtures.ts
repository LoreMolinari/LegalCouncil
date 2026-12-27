/**
 * Shared helpers for the seat projection API tests: typed HTTP reads, parent runs seeded through
 * the db layer (the way the engine's store leaves them), and a finalized case made over HTTP.
 */

import type Database from 'better-sqlite3';
import { createRun, updateRun } from '../../src/db/index.js';
import { createCaseRecord } from '../../src/services/workspace.js';
import { appendTranscriptFixture } from '../helpers/db-fixtures.js';

/** The `seats` element on the wire. */
export interface SeatJson {
  id: string;
  kind: string;
  optional: boolean;
  sub_run_ids: string[];
}

export interface RunViewJson {
  id: string;
  seats: SeatJson[];
}

export interface RunResultsJson {
  run: RunViewJson;
  transcript_count: number;
}

export interface EntryJson {
  id: string;
  run_id: string;
  sequence: number;
  actor: string;
  seat: string;
  is_ai_generated: boolean;
}

export interface CursorPageJson {
  entries: EntryJson[];
  next_after: number;
}

export interface OffsetPageJson {
  entries: EntryJson[];
  total: number;
  limit: number;
  offset: number;
}

/** A typed, authenticated HTTP client of one running API server. */
export interface SeatApi {
  get<T>(path: string): Promise<{ status: number; json: T }>;
  post<T>(path: string, body: unknown): Promise<{ status: number; json: T }>;
  /** The seats of a run as the detail endpoint reports them. */
  seatsOf(runId: string): Promise<SeatJson[]>;
}

export function seatApi(base: string, token: string): SeatApi {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const read = async <T>(res: Response) => ({ status: res.status, json: (await res.json()) as T });
  const api: SeatApi = {
    get: async <T>(path: string) => read<T>(await fetch(`${base}/api/v1${path}`, { headers })),
    post: async <T>(path: string, body: unknown) =>
      read<T>(
        await fetch(`${base}/api/v1${path}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        }),
      ),
    seatsOf: async (runId) =>
      (await api.get<{ run: RunViewJson }>(`/runs/${runId}`)).json.run.seats,
  };
  return api;
}

export interface SeedParent {
  procedure_id?: string;
  procedure_version?: string;
  /** [sub-run index, actor, is_ai_generated?] in write order. */
  acts: Array<[number, string, boolean?]>;
  n_runs?: number;
}

let counter = 0;

/** A running parent run with its sub-runs and transcript rows. Returns the parent id. */
export function seedParent(db: Database.Database, caseId: string, seed: SeedParent): string {
  const id = `seat-run-${++counter}`;
  const procedure = seed.procedure_id ?? 'civil_ordinary';
  const version = seed.procedure_version ?? '2';
  const nRuns = seed.n_runs ?? Math.max(1, ...seed.acts.map(([n]) => n));
  createRun(db, {
    id,
    case_id: caseId,
    procedure_id: procedure,
    procedure_version: version,
    n_runs: nRuns,
    axes_json: '[]',
  });
  updateRun(db, id, { status: 'running' });
  for (let n = 1; n <= nRuns; n++) {
    createRun(db, {
      id: `${id}-${n}`,
      case_id: caseId,
      procedure_id: procedure,
      procedure_version: version,
      n_runs: 1,
      axes_json: '[]',
    });
    db.prepare('UPDATE runs SET parent_run_id = ? WHERE id = ?').run(id, `${id}-${n}`);
  }
  for (const [n, actor, ai] of seed.acts) {
    appendTranscriptFixture(db, {
      run_id: `${id}-${n}`,
      actor,
      act_type: 'written',
      content: `${actor} acts in ${n}`,
      is_ai_generated: ai ?? true,
    });
  }
  return id;
}

/** A case with an uploaded document and a finalized local dossier, made through the API. */
export async function finalizedCase(
  db: Database.Database,
  api: SeatApi,
  caseId: string,
): Promise<string> {
  createCaseRecord(db, {
    id: caseId,
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2024-01-15',
  });
  await api.post(`/cases/${caseId}/documents`, {
    filename: 'base.txt',
    side: 'attore',
    classification: 'claim',
    content_base64: Buffer.from(
      'Il contratto di locazione è stato firmato il 15/01/2024 tra le parti. Art. 1571 c.c.',
    ).toString('base64'),
  });
  await api.post(`/cases/${caseId}/dossier/draft`, { mode: 'local' });
  await api.post(`/cases/${caseId}/dossier/finalize`, {});
  return caseId;
}
