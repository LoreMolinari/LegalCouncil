import type Database from 'better-sqlite3';
import { fileURLToPath } from 'node:url';
import { vi } from 'vitest';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { createRunRecord, startLaunch } from '../../src/services/run-coordinator.js';
import { setConfigValue } from '../../src/services/settings.js';
import * as exitWorker from '../../src/services/strict-v2-exit.js';
import {
  createCaseRecord,
  draftDossierLocally,
  finalizeCaseDossier,
  uploadDocument,
} from '../../src/services/workspace.js';

/** Run the supervised strict-v2 child from source, as the production launch does once compiled. */
export function useSourceStrictWorker(): void {
  const spawn = exitWorker.spawnStrictV2HandshakenExitWorker;
  vi.spyOn(exitWorker, 'spawnStrictV2HandshakenExitWorker').mockImplementation(
    (binding, command, _args, options, timeout, startup, gated, graceful) =>
      spawn(
        binding,
        command,
        [
          fileURLToPath(new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url)),
          fileURLToPath(
            new URL('../../src/services/strict-v2-supervised-child.ts', import.meta.url),
          ),
        ],
        options,
        timeout,
        startup,
        gated,
        graceful,
      ),
  );
}

export interface ProductionCase {
  caseId: string;
  runId: string;
  documentPath: string;
  /** A phrase from the uploaded document that the dossier and the launch snapshot carry. */
  secret: string;
}

/**
 * Create a case with one document and a finalized dossier, then launch it through the production
 * strict-v2 path with the offline mock provider. With `failAt` the mock fails on that call and
 * the run keeps its reservation.
 */
export async function launchProductionCase(
  db: Database.Database,
  caseId: string,
  options: { failAt?: number; fidelity?: 'full' | 'compressed' } = {},
): Promise<ProductionCase> {
  setConfigValue(db, 'default_provider', 'mock');
  setConfigValue(db, 'default_model', '');
  const secret = `Clausola riservata ${caseId} firmata il 15/01/2024.`;
  createCaseRecord(db, {
    id: caseId,
    procedure_type: 'civil',
    role: 'attore',
    proceeding_start_date: '2024-01-15',
  });
  const document = uploadDocument(db, caseId, {
    filename: 'atto.txt',
    data: Buffer.from(secret),
    side: 'attore',
    classification: 'claim',
  });
  await draftDossierLocally(db, caseId);
  finalizeCaseDossier(db, caseId);
  const run = createRunRecord(db, caseId, {
    procedureId: 'civil_ordinary',
    nRuns: 1,
    profile: options.fidelity ? { fidelity: options.fidelity } : undefined,
  });
  if (options.failAt !== undefined) vi.stubEnv('LC_MOCK_FAIL_AT', String(options.failAt));
  try {
    const handle = await startLaunch(db, run.id, { registry: new LaunchRegistry() });
    if (options.failAt === undefined) await handle.done;
    else await handle.done.catch(() => {});
  } finally {
    if (options.failAt !== undefined) vi.unstubAllEnvs();
  }
  const documentPath = db
    .prepare('SELECT file_path FROM documents WHERE id = ?')
    .pluck()
    .get(document.id) as string;
  return { caseId, runId: run.id, documentPath, secret };
}

/** Every row of every table, for "nothing changed" comparisons. */
export function databaseContents(db: Database.Database): Record<string, unknown[]> {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .pluck()
    .all() as string[];
  return Object.fromEntries(
    tables.map((table) => [table, db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all()]),
  );
}

/**
 * Columns of any table whose value contains one of the needles, as `table.column`. Blob columns
 * are searched byte-wise, so a snapshot that embeds the dossier text is found too.
 */
export function tracesOf(db: Database.Database, needles: readonly string[]): string[] {
  const hits: string[] = [];
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
    )
    .pluck()
    .all() as string[];
  for (const table of tables) {
    const columns = db
      .prepare('SELECT name FROM pragma_table_info(?)')
      .pluck()
      .all(table) as string[];
    for (const column of columns) {
      for (const needle of needles) {
        const found = db
          .prepare(
            `SELECT 1 FROM "${table}" WHERE instr(CAST("${column}" AS BLOB), CAST(? AS BLOB)) > 0 LIMIT 1`,
          )
          .get(needle);
        if (found) hits.push(`${table}.${column}`);
      }
    }
  }
  return [...new Set(hits)];
}
