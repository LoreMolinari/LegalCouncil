/** `lc cases finalize-dossier <case_id>` — finalize the dossier (required before a run). */

import type { Command } from 'commander';
import * as workspace from '../../services/workspace.js';
import { openDb, closeDb } from '../../db/connection.js';
import { emitEvent, outputMode, printLines } from '../output.js';
import { fail } from '../fail.js';

export function registerDossierFinalize(cases: Command, program: Command): void {
  cases
    .command('finalize-dossier <case_id>')
    .description('Finalize the dossier (required before running simulation)')
    .action((caseId: string) => {
      const mode = outputMode(program);
      const db = openDb();
      try {
        workspace.finalizeCaseDossier(db, caseId);
        printLines(mode, [
          `Dossier finalized for case ${caseId}.`,
          'You can now create and launch simulation runs.',
        ]);
        emitEvent(mode, 'dossier_finalized', { case_id: caseId });
      } catch (err) {
        fail(mode, err);
      } finally {
        closeDb();
      }
    });
}
