/** `lc cases review-dossier <case_id>` — show the current dossier. */

import type { Command } from 'commander';
import { openDb, closeDb } from '../../db/connection.js';
import { getCaseOrThrow, getDossierView } from '../../services/workspace.js';
import { emitEvent, outputMode, printDocument, printLines } from '../output.js';
import { dossierDocument, dossierLines } from '../render.js';

export function registerDossierReview(cases: Command, program: Command): void {
  cases
    .command('review-dossier <case_id>')
    .description('Show the current dossier for review')
    .option('--json', 'Output as JSON')
    .action((caseId: string, options: { json?: boolean }) => {
      const mode = outputMode(program, { json: options.json });
      const db = openDb();
      try {
        getCaseOrThrow(db, caseId);
        const dossier = getDossierView(db, caseId);
        printDocument(mode, dossierDocument(caseId, dossier));
        printLines(mode, dossierLines(caseId, dossier));
        emitEvent(mode, 'dossier_reviewed', { case_id: caseId, finalized: dossier.finalized });
      } finally {
        closeDb();
      }
    });
}
