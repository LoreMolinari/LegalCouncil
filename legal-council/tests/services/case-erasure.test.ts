import type Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiServer, type ApiServer } from '../../src/api/server.js';
import { ERASURE_VACUUM_KEY } from '../../src/db/case-erasure-residue.js';
import { closeDb, openDb } from '../../src/db/index.js';
import { createRun, updateRun } from '../../src/db/runs.js';
import { createCaseRecord, deleteCaseRecord } from '../../src/services/cases.js';
import { uploadDocument } from '../../src/services/document-uploads.js';
import { ServiceError } from '../../src/services/errors.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { listRunTranscript } from '../../src/services/run-reads.js';
import {
  findProcedure,
  findProcedureForProfile,
  matchesRetainedProcedure,
} from '../../src/services/run-setup.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';
import {
  databaseContents,
  launchProductionCase,
  tracesOf,
  useSourceStrictWorker,
  type ProductionCase,
} from '../helpers/production-case.js';

const TOKEN = 'e'.repeat(64);
let db: Database.Database;
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'lc-case-erasure-'));
  db = openDb({ path: join(directory, 'erasure.sqlite') });
  useSourceStrictWorker();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  closeDb();
  await rm(directory, { recursive: true, force: true });
});

function caseDirectory(caseId: string): string {
  return join(homedir(), '.legal-council', 'documents', caseId);
}

function runIdsOf(caseId: string): string[] {
  return db.prepare('SELECT id FROM runs WHERE case_id = ?').pluck().all(caseId) as string[];
}

function expectErased(launched: ProductionCase, runIds: string[]): void {
  expect(tracesOf(db, [launched.caseId, launched.secret, ...runIds])).toEqual([]);
  expect(existsSync(launched.documentPath)).toBe(false);
  expect(existsSync(caseDirectory(launched.caseId))).toBe(false);
}

async function withServer<T>(use: (base: string) => Promise<T>): Promise<T> {
  const server: ApiServer = createApiServer({ db, token: TOKEN, logger: () => {} });
  const address = await server.listen(0, '127.0.0.1');
  try {
    return await use(`${address.url}/api/v1`);
  } finally {
    await server.close();
  }
}

function deleteOverHttp(base: string, caseId: string): Promise<Response> {
  return fetch(`${base}/cases/${caseId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
  });
}

function uploadCaseDocument(caseId: string): string {
  createCaseRecord(db, {
    id: caseId,
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2024-01-15',
  });
  return filePathOf(uploadDocument(db, caseId, input('atto.txt')).id);
}

function input(filename: string) {
  return {
    filename,
    data: Buffer.from('Documento di prova.'),
    side: 'attore',
    classification: 'claim',
  };
}

function filePathOf(documentId: string): string {
  return db
    .prepare('SELECT file_path FROM documents WHERE id = ?')
    .pluck()
    .get(documentId) as string;
}

it('keeps a new case’s documents when it reuses an ID during file cleanup', async () => {
  const originalPath = uploadCaseDocument('reused');
  const deleting = deleteCaseRecord(db, 'reused', new LaunchRegistry());
  const replacementPath = uploadCaseDocument('reused');

  await deleting;

  expect(existsSync(originalPath)).toBe(false);
  expect(existsSync(replacementPath)).toBe(true);
});

it('removes the file of a document another process added before the erasing transaction', async () => {
  const firstPath = uploadCaseDocument('late-document');
  createRun(db, {
    id: 'late-document-run',
    case_id: 'late-document',
    procedure_id: 'civil_ordinary',
    procedure_version: '2',
    n_runs: 1,
    axes_json: '[]',
  });
  updateRun(db, 'late-document-run', { status: 'completed' });
  let latePath = '';
  // The launch check runs inside the erasing transaction: commit a document there first.
  const registry = {
    has: () => {
      latePath ||= filePathOf(uploadDocument(db, 'late-document', input('tardivo.txt')).id);
      return false;
    },
  } as unknown as LaunchRegistry;
  const log = vi.fn();

  await deleteCaseRecord(db, 'late-document', registry, log);

  expect(latePath).not.toBe('');
  expect(existsSync(firstPath)).toBe(false);
  expect(existsSync(latePath)).toBe(false);
  expect(log).not.toHaveBeenCalled();
});

it('removes managed files even when the residue cleanup marker cannot be read', async () => {
  const documentPath = uploadCaseDocument('bad-marker');
  db.prepare('INSERT INTO app_state (key, value) VALUES (?, ?)').run(
    ERASURE_VACUUM_KEY,
    'invalid JSON',
  );

  const response = await withServer((base) => deleteOverHttp(base, 'bad-marker'));

  expect(response.status).toBe(204);
  expect(existsSync(documentPath)).toBe(false);
});

it('recognizes both historical and new compressed procedure snapshots without accepting other changes', () => {
  const fixture = strictV2InitialFixture();
  try {
    const { run } = fixture.input.snapshot;
    run.root.procedure_id = 'civil_ordinary';
    run.root.profile.fidelity = 'compressed';
    run.procedure = findProcedure('civil_ordinary');
    expect(matchesRetainedProcedure(run)).toBe(true);
    run.procedure = findProcedureForProfile('civil_ordinary', run.root.profile);
    expect(matchesRetainedProcedure(run)).toBe(true);
    run.procedure.phases[0].turns = [];
    expect(matchesRetainedProcedure(run)).toBe(false);
  } finally {
    fixture.db.close();
  }
});

describe('erasing a case after a production launch', () => {
  it('erases a compressed run that completed a single combined submission round', async () => {
    const launched = await launchProductionCase(db, 'compressed', { fidelity: 'compressed' });
    const transcript = listRunTranscript(db, launched.runId, 100, 0);
    const briefs = transcript.filter((entry) => entry.phase_id === 'memorie_integrative');
    expect(briefs.map((entry) => entry.actor).sort()).toEqual(['attore', 'convenuto']);
    expect(transcript.some((entry) => entry.phase_id === 'decisione')).toBe(true);
    const runIds = runIdsOf(launched.caseId);
    await deleteCaseRecord(db, launched.caseId, new LaunchRegistry());
    expectErased(launched, runIds);
  }, 60_000);

  it('removes every row and managed file of a case whose run completed', async () => {
    const launched = await launchProductionCase(db, 'erase-service');
    const kept = await launchProductionCase(db, 'kept-service');
    const runIds = runIdsOf(launched.caseId);
    expect(tracesOf(db, [launched.secret])).toContain('strict_v2_roots.snapshot_bytes');

    await deleteCaseRecord(db, launched.caseId, new LaunchRegistry());

    expectErased(launched, runIds);
    expect(tracesOf(db, [kept.secret])).toContain('strict_v2_roots.snapshot_bytes');
    expect(existsSync(kept.documentPath)).toBe(true);
  }, 60000);

  it('keeps other journals and receipts append-only and launches working after an erasure', async () => {
    const erased = await launchProductionCase(db, 'erase-first');
    const kept = await launchProductionCase(db, 'kept-append-only');
    await deleteCaseRecord(db, erased.caseId, new LaunchRegistry());

    for (const table of [
      'strict_v2_journal',
      'strict_v2_operation_receipts',
      'strict_v2_call_receipts',
    ])
      expect(() => db.prepare(`DELETE FROM ${table} WHERE root_id = ?`).run(kept.runId)).toThrow(
        'strict evidence is append-only',
      );
    expect(tracesOf(db, [kept.runId])).toContain('strict_v2_journal.root_id');
    const next = await launchProductionCase(db, 'launch-after-erasure');
    expect(db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(next.runId)).toBe(
      'completed',
    );
  }, 60000);

  it('answers DELETE /cases/:caseId with 204 and erases the case', async () => {
    const launched = await launchProductionCase(db, 'erase-http');
    const runIds = runIdsOf(launched.caseId);

    const response = await withServer((base) => deleteOverHttp(base, launched.caseId));

    expect(response.status).toBe(204);
    expectErased(launched, runIds);
  }, 60000);

  it('refuses a case whose run still holds its reservation and removes nothing', async () => {
    const launched = await launchProductionCase(db, 'erase-held', { failAt: 2 });
    expect(db.prepare('SELECT status FROM runs WHERE id = ?').pluck().get(launched.runId)).toBe(
      'running',
    );
    const before = databaseContents(db);

    await expect(deleteCaseRecord(db, launched.caseId, new LaunchRegistry())).rejects.toMatchObject(
      { code: 'conflict' } satisfies Partial<ServiceError>,
    );
    const response = await withServer((base) => deleteOverHttp(base, launched.caseId));

    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe('conflict');
    expect(databaseContents(db)).toEqual(before);
    expect(existsSync(launched.documentPath)).toBe(true);
  }, 60000);

  it('refuses a case whose run is registered as launching in this process', async () => {
    const launched = await launchProductionCase(db, 'erase-registered');
    const registry = new LaunchRegistry();
    registry.register(launched.runId, { stopGracefully: () => {}, done: new Promise(() => {}) });
    const before = databaseContents(db);

    await expect(deleteCaseRecord(db, launched.caseId, registry)).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(databaseContents(db)).toEqual(before);
  }, 60000);
});
