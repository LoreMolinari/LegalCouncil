import { writeSync } from 'node:fs';
import { closeDb, openDb } from '../../dist/db/index.js';
import { LaunchRegistry } from '../../dist/services/launch-registry.js';
import { createRunRecord, startLaunch } from '../../dist/services/run-coordinator.js';
import { setConfigValue } from '../../dist/services/settings.js';
import {
  createCaseRecord,
  draftDossierLocally,
  finalizeCaseDossier,
  uploadDocument,
} from '../../dist/services/workspace.js';

const [path, mode, runId] = process.argv.slice(2);
if (!path || !mode) throw new Error('Missing process arguments');
const db = openDb({ path });

try {
  if (mode === 'seed') {
    setConfigValue(db, 'default_provider', 'mock');
    setConfigValue(db, 'global_budget_usd', '1');
    createCaseRecord(db, {
      id: 'case',
      procedure_type: 'civil',
      role: 'attore',
      proceeding_start_date: '2024-01-15',
    });
    uploadDocument(db, 'case', {
      filename: 'atto.txt',
      data: Buffer.from('Il contratto è stato sottoscritto il 15/01/2024.'),
      side: 'attore',
      classification: 'claim',
    });
    await draftDossierLocally(db, 'case');
    finalizeCaseDossier(db, 'case');
    const first = createRunRecord(db, 'case', {
      procedureId: 'civil_ordinary',
      nRuns: 1,
      capUsd: 1,
    });
    const second = createRunRecord(db, 'case', {
      procedureId: 'civil_ordinary',
      nRuns: 1,
      capUsd: 1,
    });
    writeSync(1, `${JSON.stringify({ first: first.id, second: second.id })}\n`);
  } else if (mode === 'launch' && runId) {
    try {
      const handle = await startLaunch(db, runId, { registry: new LaunchRegistry() });
      writeSync(1, 'accepted\n');
      await handle.done;
      writeSync(1, 'completed\n');
    } catch (error) {
      writeSync(
        1,
        `rejected ${JSON.stringify({
          code: (error as { code?: string }).code,
          message: error instanceof Error ? error.message : String(error),
        })}\n`,
      );
    }
  } else {
    throw new Error('Invalid process arguments');
  }
} finally {
  closeDb();
}
