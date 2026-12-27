// Erasing a case must not leave its text in the database file or in the -wal file next to it.

import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getAppState } from '../../src/db/app-state.js';
import { eraseCase } from '../../src/db/case-erasure.js';
import { ERASURE_VACUUM_KEY } from '../../src/db/case-erasure-residue.js';
import { createCase } from '../../src/db/cases.js';
import { closeDb, openDb } from '../../src/db/connection.js';
import { createDossier } from '../../src/db/dossier.js';
import { createRun, updateRun } from '../../src/db/runs.js';
import { openStrictV2Worker, prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { appendEngineTranscript } from '../../src/db/transcripts.js';

const MARKER = 'ERASED-DOSSIER-MARKER';
let directory: string;

afterEach(() => {
  closeDb();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

function caseWithMarker(db: Database.Database, marker = MARKER, size = 2000): string {
  const created = createCase(db, {
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2025-01-01',
  });
  createDossier(db, {
    case_id: created.id,
    facts: `${marker} ${'x'.repeat(size)}`,
    issues: '',
    timeline: '',
  });
  return created.id;
}

function containsMarker(path: string): boolean {
  return existsSync(path) && readFileSync(path).includes(Buffer.from(MARKER));
}

interface Seeded {
  db: Database.Database;
  path: string;
  caseId: string;
}

function runOf(db: Database.Database, caseId: string): string {
  return createRun(db, {
    case_id: caseId,
    procedure_id: 'civil',
    procedure_version: '1',
    n_runs: 1,
    axes_json: '{}',
  }).id;
}

/** A finished case whose transcripts a worker connection wrote and partly deleted. */
function seedWorkerResidue(prepare: (worker: Database.Database) => void): Seeded {
  directory = mkdtempSync(join(tmpdir(), 'lc-erasure-residue-'));
  const path = join(directory, 'legal-council.db');
  const db = openDb({ path });
  const caseId = caseWithMarker(db);
  const run = { id: runOf(db, caseId) };
  // Opened the way the supervised and prespawn workers open the database.
  const worker = openStrictV2Worker(path);
  prepare(worker);
  for (let index = 0; index < 40; index += 1) {
    appendEngineTranscript(worker, {
      id: `t-${index}`,
      run_id: run.id,
      actor: 'giudice',
      act_type: 'oral',
      content: `${MARKER} ${index} ${'y'.repeat(600)}`,
      is_ai_generated: true,
      phase_id: 'p',
      turn_act: 'a',
      timestamp: '2025-01-01T00:00:00.000Z',
    });
  }
  // Deleting inside the worker frees cells that still hold the earlier text.
  worker.prepare('DELETE FROM transcripts WHERE sequence_number % 2 = 0').run();
  worker.close();
  updateRun(db, run.id, { status: 'completed' });
  return { db, path, caseId };
}

function eraseAfterWorkerWrites(prepare: (worker: Database.Database) => void): string {
  const { db, path, caseId } = seedWorkerResidue(prepare);
  expect(eraseCase(db, caseId)).toBe('erased');
  return path;
}

describe('case erasure residue', () => {
  it('leaves the marker neither in the database file nor in the -wal file', () => {
    directory = mkdtempSync(join(tmpdir(), 'lc-erasure-residue-'));
    const path = join(directory, 'legal-council.db');
    const db = openDb({ path });
    const caseId = caseWithMarker(db);
    db.pragma('wal_checkpoint(PASSIVE)');
    expect(containsMarker(`${path}-wal`)).toBe(true);

    expect(eraseCase(db, caseId)).toBe('erased');

    expect(containsMarker(path)).toBe(false);
    expect(containsMarker(`${path}-wal`)).toBe(false);
  });

  it('leaves no marker from transcripts a worker connection wrote and deleted', () => {
    const path = eraseAfterWorkerWrites(prepareStrictV2Writer);

    expect(containsMarker(path)).toBe(false);
    expect(containsMarker(`${path}-wal`)).toBe(false);
  });

  it('removes free-space residue an older worker left without secure_delete', () => {
    const path = eraseAfterWorkerWrites((worker) => worker.pragma('secure_delete = OFF'));

    expect(containsMarker(path)).toBe(false);
    expect(containsMarker(`${path}-wal`)).toBe(false);
  });

  it('warns, without case data, when a reader keeps the -wal file from being truncated', () => {
    directory = mkdtempSync(join(tmpdir(), 'lc-erasure-residue-'));
    const path = join(directory, 'legal-council.db');
    const db = openDb({ path });
    db.pragma('busy_timeout = 0');
    const caseId = caseWithMarker(db);
    const reader = new Database(path);
    reader.exec('BEGIN');
    reader.prepare('SELECT count(*) FROM cases').get();
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);

    try {
      expect(eraseCase(db, caseId)).toBe('erased');
    } finally {
      reader.exec('COMMIT');
      reader.close();
    }

    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0]![0]);
    expect(message).toMatch(/-wal/);
    expect(message).not.toContain(caseId);
    expect(message).not.toContain(MARKER);
  });

  it('keeps the erasure and warns without case data when VACUUM is busy', () => {
    directory = mkdtempSync(join(tmpdir(), 'lc-erasure-residue-'));
    const db = openDb({ path: join(directory, 'legal-council.db') });
    const caseId = caseWithMarker(db);
    const exec = db.exec.bind(db);
    vi.spyOn(db, 'exec').mockImplementation((sql: string) => {
      if (sql === 'VACUUM') throw new Error('SQLITE_BUSY: database is locked');
      return exec(sql);
    });
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);

    expect(eraseCase(db, caseId)).toBe('erased');

    expect(db.prepare('SELECT 1 FROM cases WHERE id = ?').get(caseId)).toBeUndefined();
    expect(getAppState(db, ERASURE_VACUUM_KEY)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0]![0]);
    expect(message).toMatch(/vacuum/i);
    expect(message).not.toContain(caseId);
    expect(message).not.toContain(MARKER);
  });

  it('does not warn when the -wal file was truncated', () => {
    directory = mkdtempSync(join(tmpdir(), 'lc-erasure-residue-'));
    const db = openDb({ path: join(directory, 'legal-council.db') });
    const caseId = caseWithMarker(db);
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);

    expect(eraseCase(db, caseId)).toBe('erased');

    expect(warn).not.toHaveBeenCalled();
  });

  it('skips VACUUM while another case has a running run, and runs it on a later erasure', () => {
    const { db, path, caseId } = seedWorkerResidue((worker) =>
      worker.pragma('secure_delete = OFF'),
    );
    const other = caseWithMarker(db, 'RUNNING-CASE');
    const otherRun = runOf(db, other);
    updateRun(db, otherRun, { status: 'running' });
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);

    expect(eraseCase(db, caseId)).toBe('erased');

    expect(containsMarker(path)).toBe(true);
    expect(getAppState(db, ERASURE_VACUUM_KEY)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0]![0]);
    expect(message).toMatch(/vacuum/i);
    expect(message).not.toContain(caseId);
    expect(message).not.toContain(MARKER);

    updateRun(db, otherRun, { status: 'completed' });
    expect(eraseCase(db, other)).toBe('erased');

    expect(containsMarker(path)).toBe(false);
    expect(containsMarker(`${path}-wal`)).toBe(false);
    expect(getAppState(db, ERASURE_VACUUM_KEY)).toBe(true);
  });

  it('runs VACUUM once per database and records it, so a later erasure leaves free pages', () => {
    directory = mkdtempSync(join(tmpdir(), 'lc-erasure-residue-'));
    const path = join(directory, 'legal-council.db');
    const db = openDb({ path });
    const first = caseWithMarker(db);
    // Large enough to free whole overflow pages, which only VACUUM would return to the file.
    const second = caseWithMarker(db, MARKER, 100_000);

    expect(eraseCase(db, first)).toBe('erased');
    expect(getAppState(db, ERASURE_VACUUM_KEY)).toBe(true);
    expect(db.pragma('freelist_count', { simple: true })).toBe(0);

    expect(eraseCase(db, second)).toBe('erased');
    expect(db.pragma('freelist_count', { simple: true })).toBeGreaterThan(0);
    expect(containsMarker(path)).toBe(false);
    expect(containsMarker(`${path}-wal`)).toBe(false);
  });

  it('opens worker connections with a 30 second busy timeout', () => {
    directory = mkdtempSync(join(tmpdir(), 'lc-erasure-residue-'));
    const path = join(directory, 'legal-council.db');
    openDb({ path });
    const worker = openStrictV2Worker(path);
    try {
      expect(worker.pragma('busy_timeout', { simple: true })).toBe(30_000);
    } finally {
      worker.close();
    }
  });
});
