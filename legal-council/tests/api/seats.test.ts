/**
 * Seat projection through the real HTTP API: `seats` on every run view shape and
 * `seat` on every transcript entry, in both pagination modes. Rows are seeded through the db
 * layer, the way the engine's store leaves them; no provider is called.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type Database from 'better-sqlite3';
import { openTestDb, closeDb, createRun, updateRun } from '../../src/db/index.js';
import { createApiServer, type ApiServer } from '../../src/api/server.js';
import { loadBundledProcedures } from '../../src/engine/procedure-loader.js';
import { createCaseRecord } from '../../src/services/workspace.js';
import { appendTranscriptFixture } from '../helpers/db-fixtures.js';

const TOKEN = 'b'.repeat(64);

let base: string;
let server: ApiServer;
let db: Database.Database;
let counter = 0;

async function get(path: string): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}/api/v1${path}`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  return { status: res.status, json: await res.json() };
}

interface Seed {
  procedure_id?: string;
  procedure_version?: string;
  /** [sub-run index, actor, is_ai_generated?] in write order. */
  acts: Array<[number, string, boolean?]>;
  n_runs?: number;
}

function seedParent(caseId: string, seed: Seed): string {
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

const seatsOf = async (runId: string) => (await get(`/runs/${runId}`)).json.run.seats;
const summary = (seats: Array<{ id: string; kind: string; sub_run_ids: string[] }>) =>
  seats.map((s) => [s.id, s.kind, s.sub_run_ids]);

beforeAll(async () => {
  db = openTestDb();
  server = createApiServer({ db, token: TOKEN, logger: () => {} });
  base = (await server.listen(0, '127.0.0.1')).url;
  createCaseRecord(db, {
    id: 'seat-case',
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2024-01-15',
  });
});

afterAll(async () => {
  await server.close();
  closeDb();
});

describe('seats on a run view', () => {
  it('lists every non-optional role in procedure order before any act, for every bundled procedure', async () => {
    const procedures = loadBundledProcedures();
    expect(procedures.length).toBeGreaterThan(0);
    for (const procedure of procedures) {
      const id = seedParent('seat-case', {
        procedure_id: procedure.id,
        procedure_version: String(procedure.version),
        acts: [],
        n_runs: 1,
      });
      const expected = procedure.roles
        .filter((r) => r.optional !== true)
        .map((r) => ({ id: r.id, kind: r.kind, optional: false, sub_run_ids: [] }));
      expect(await seatsOf(id), procedure.id).toEqual(expected);
    }
  });

  it('shows an optional role only after its first recorded act, in procedure order', async () => {
    const id = seedParent('seat-case', {
      procedure_id: 'penal_dibattimento',
      acts: [
        [1, 'giudice'],
        [1, 'pubblico_ministero'],
      ],
      n_runs: 2,
    });
    let seats = await seatsOf(id);
    expect(seats.map((s: any) => s.id)).toEqual([
      'pubblico_ministero',
      'difesa_imputato',
      'giudice',
      'imputato',
    ]);

    appendTranscriptFixture(db, {
      run_id: `${id}-2`,
      actor: 'difesa_parte_civile',
      act_type: 'written',
      content: 'late',
      is_ai_generated: true,
    });
    seats = await seatsOf(id);
    expect(summary(seats)).toEqual([
      ['pubblico_ministero', 'prosecutor', [`${id}-1`]],
      ['difesa_imputato', 'party_counsel', []],
      ['difesa_parte_civile', 'party_counsel', [`${id}-2`]],
      ['giudice', 'judge', [`${id}-1`]],
      ['imputato', 'party', []],
    ]);
    expect(seats.find((s: any) => s.id === 'difesa_parte_civile').optional).toBe(true);
  });

  it('adds unknown actors after known seats in raw-id order, including a second judge', async () => {
    const id = seedParent('seat-case', {
      acts: [
        [1, 'zeta_perito'],
        [1, 'giudice'],
        [1, 'giudice_2'],
        [1, 'Alfa'],
        [1, 'attore'],
      ],
    });
    expect(summary(await seatsOf(id))).toEqual([
      ['attore', 'party_counsel', [`${id}-1`]],
      ['convenuto', 'party_counsel', []],
      ['giudice', 'judge', [`${id}-1`]],
      ['Alfa', 'unknown', [`${id}-1`]],
      ['giudice_2', 'unknown', [`${id}-1`]],
      ['zeta_perito', 'unknown', [`${id}-1`]],
    ]);
  });

  it('keeps legacy non-AI entries as seats', async () => {
    const id = seedParent('seat-case', { acts: [[1, 'attore', false]] });
    const seats = await seatsOf(id);
    expect(seats.find((s: any) => s.id === 'attore').sub_run_ids).toEqual([`${id}-1`]);
    const page = (await get(`/runs/${id}/transcript?after=0`)).json;
    expect(page.entries[0]).toMatchObject({
      actor: 'attore',
      seat: 'attore',
      is_ai_generated: false,
    });
  });

  it('returns generic seats for observed actors when the procedure is unavailable', async () => {
    const id = seedParent('seat-case', {
      procedure_id: 'retired_procedure',
      acts: [
        [1, 'b_actor'],
        [1, 'a_actor'],
      ],
    });
    const res = await get(`/runs/${id}`);
    expect(res.status).toBe(200);
    expect(summary(res.json.run.seats)).toEqual([
      ['a_actor', 'unknown', [`${id}-1`]],
      ['b_actor', 'unknown', [`${id}-1`]],
    ]);
    expect(res.json.run.seats.every((s: any) => s.optional === false)).toBe(true);
  });

  it('does not substitute another version when the stored version differs', async () => {
    const id = seedParent('seat-case', { procedure_version: '1', acts: [[1, 'attore']] });
    const res = await get(`/runs/${id}`);
    expect(res.status).toBe(200);
    expect(summary(res.json.run.seats)).toEqual([['attore', 'unknown', [`${id}-1`]]]);
    // Same id and no acts: nothing observed, so no seats at all.
    const empty = seedParent('seat-case', { procedure_version: '99', acts: [], n_runs: 1 });
    expect(await seatsOf(empty)).toEqual([]);
  });

  it('attributes interleaved sub-runs with overlapping sequence numbers without loss', async () => {
    const id = seedParent('seat-case', {
      acts: [
        [1, 'attore'],
        [2, 'convenuto'],
        [1, 'convenuto'],
        [2, 'attore'],
        [3, 'giudice'],
        [2, 'giudice'],
      ],
    });
    expect(summary(await seatsOf(id))).toEqual([
      ['attore', 'party_counsel', [`${id}-1`, `${id}-2`]],
      ['convenuto', 'party_counsel', [`${id}-1`, `${id}-2`]],
      ['giudice', 'judge', [`${id}-2`, `${id}-3`]],
    ]);
    const all = (await get(`/runs/${id}/transcript?after=0&limit=100`)).json.entries;
    expect(all).toHaveLength(6);
    expect(all.filter((e: any) => e.sequence === 1)).toHaveLength(3);
    for (const e of all) expect(e.seat).toBe(e.actor);
    const pairs = all.map((e: any) => `${e.run_id}:${e.sequence}:${e.seat}`);
    expect(pairs).toEqual([
      `${id}-1:1:attore`,
      `${id}-2:1:convenuto`,
      `${id}-1:2:convenuto`,
      `${id}-2:2:attore`,
      `${id}-3:1:giudice`,
      `${id}-2:3:giudice`,
    ]);
  });

  it('does not depend on page boundaries or on any transcript read', async () => {
    const acts: Seed['acts'] = [];
    for (let i = 0; i < 12; i++) acts.push([1, 'attore']);
    acts.push([2, 'giudice']);
    const id = seedParent('seat-case', { acts });
    const before = await seatsOf(id);
    // Reading a one-entry page changes nothing about membership.
    await get(`/runs/${id}/transcript?limit=1&offset=0`);
    expect(await seatsOf(id)).toEqual(before);
    expect(summary(before)).toEqual([
      ['attore', 'party_counsel', [`${id}-1`]],
      ['convenuto', 'party_counsel', []],
      ['giudice', 'judge', [`${id}-2`]],
    ]);
  });
});

describe('seats on every run response shape', () => {
  it('appears on list, results and compare, matching the detail view', async () => {
    const a = seedParent('seat-case', { acts: [[1, 'attore']] });
    const b = seedParent('seat-case', { procedure_id: 'retired', acts: [[1, 'x']] });
    const detailA = (await get(`/runs/${a}`)).json.run;
    const detailB = (await get(`/runs/${b}`)).json.run;

    const list = (await get('/cases/seat-case/runs')).json.runs;
    expect(list.find((r: any) => r.id === a).seats).toEqual(detailA.seats);
    expect(list.find((r: any) => r.id === b).seats).toEqual(detailB.seats);

    const results = (await get(`/runs/${a}/results`)).json.results;
    expect(results.run.seats).toEqual(detailA.seats);

    const compare = (await get(`/runs/compare?left=${a}&right=${b}`)).json;
    expect(compare.left.run.seats).toEqual(detailA.seats);
    expect(compare.right.run.seats).toEqual(detailB.seats);
    expect(compare.right.run.seats[0].kind).toBe('unknown');
  });

  it('appears on the create response', async () => {
    const { finalizedCase, seatApi } = await import('./seat-fixtures.js');
    const caseId = await finalizedCase(db, seatApi(base, TOKEN), 'seat-create-case');
    const res = await fetch(`${base}/api/v1/cases/${caseId}/runs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ procedure_id: 'civil_ordinary', n_runs: 1 }),
    });
    expect(res.status).toBe(201);
    const run = ((await res.json()) as { run: any }).run;
    expect(run.seats.map((s: any) => s.id)).toEqual(['attore', 'convenuto', 'giudice']);
    expect(run.seats.every((s: any) => s.sub_run_ids.length === 0)).toBe(true);
  });
});

describe('seat on transcript entries', () => {
  it('equals the raw actor in both pagination modes and keeps existing fields and cursor semantics', async () => {
    const id = seedParent('seat-case', {
      acts: [
        [1, 'attore'],
        [2, 'Strano Attore'],
        [1, 'giudice'],
      ],
    });
    const offset = (await get(`/runs/${id}/transcript?limit=10&offset=0`)).json;
    expect(offset).toMatchObject({ total: 3, limit: 10, offset: 0 });
    for (const e of offset.entries) {
      expect(e.seat).toBe(e.actor);
      expect(Object.keys(e).sort()).toEqual(
        [
          'act_type',
          'actor',
          'content',
          'id',
          'is_ai_generated',
          'phase_id',
          'run_id',
          'seat',
          'sequence',
          'timestamp',
          'turn_act',
        ].sort(),
      );
    }

    const first = (await get(`/runs/${id}/transcript?after=0&limit=2`)).json;
    expect(first.entries).toHaveLength(2);
    expect(first.entries.map((e: any) => e.seat)).toEqual(['attore', 'Strano Attore']);
    const second = (await get(`/runs/${id}/transcript?after=${first.next_after}&limit=2`)).json;
    expect(second.entries.map((e: any) => e.seat)).toEqual(['giudice']);
    expect(second.next_after).toBeGreaterThan(first.next_after);
    const drained = (await get(`/runs/${id}/transcript?after=${second.next_after}`)).json;
    expect(drained).toMatchObject({ entries: [], next_after: second.next_after });
  });

  it('still reads transcript and run when the procedure is unavailable', async () => {
    const id = seedParent('seat-case', { procedure_id: 'retired', acts: [[1, 'attore']] });
    expect((await get(`/runs/${id}/transcript?limit=5&offset=0`)).status).toBe(200);
    expect((await get(`/runs/${id}/transcript?after=0`)).status).toBe(200);
  });
});
