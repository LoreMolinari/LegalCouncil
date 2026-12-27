/**
 * `lc cases` — case lifecycle commands. One module per command; this file only registers them.
 */

import type { Command } from 'commander';
import { registerCaseCreate } from './create.js';
import { registerDossierDraft } from './draft-dossier.js';
import { registerDossierFinalize } from './finalize-dossier.js';
import { registerCaseList } from './list.js';
import { registerDossierReview } from './review-dossier.js';
import { registerCaseUpload } from './upload.js';

export function registerCasesCommands(program: Command): void {
  const cases = program.command('cases');
  cases.description('Manage legal cases');
  registerCaseCreate(cases, program);
  registerCaseUpload(cases, program);
  registerCaseList(cases, program);
  registerDossierReview(cases, program);
  registerDossierDraft(cases, program);
  registerDossierFinalize(cases, program);
}
