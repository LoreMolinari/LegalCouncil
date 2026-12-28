/** `lc cases draft-dossier <case_id>` — generate a dossier draft from the uploaded documents. */

import type { Command } from 'commander';
import * as workspace from '../../services/workspace.js';
import { openDb, closeDb } from '../../db/connection.js';
import { emitEvent, outputMode, printDocument, printLines } from '../output.js';
import { dossierDraftLines } from '../render.js';
import { fail } from '../fail.js';
import { warnLocalhostProxy } from '../localhost-warning.js';
import { currentLaunchDestination } from '../../services/run-launch.js';
import { ServiceError } from '../../services/errors.js';

interface DraftConfirmation {
  confirmProviderDisclosure?: boolean;
  expectedProvider?: string;
  expectedBaseUrl?: string;
  expectedModel?: string;
}

/** Returns when every confirmation term is given; otherwise fails with the disclosure. */
async function requireDraftDisclosure(
  db: ReturnType<typeof openDb>,
  caseId: string,
  options: DraftConfirmation,
): Promise<void> {
  if (
    options.confirmProviderDisclosure &&
    options.expectedProvider !== undefined &&
    options.expectedBaseUrl !== undefined &&
    options.expectedModel !== undefined
  )
    return;
  try {
    await workspace.draftDossierWithAi(db, caseId, { providerDisclosureConfirmed: false });
  } catch (error) {
    if (!(error instanceof ServiceError) || error.code !== 'consent_required') throw error;
    throw new ServiceError(
      'consent_required',
      `${error.message} A LiteLLM proxy may forward text to another provider. Repeat with --confirm-provider-disclosure, --expected-provider, --expected-base-url (use an empty URL for mock) and --expected-model (mock for mock).`,
    );
  }
  throw new ServiceError('consent_required', 'Confirm the AI drafting destination.');
}

export function registerDossierDraft(cases: Command, program: Command): void {
  cases
    .command('draft-dossier <case_id>')
    .description('Generate a dossier draft from uploaded documents')
    .option('--ai', 'Use AI extraction (sends document text to the AI provider)')
    .option(
      '--confirm-provider-disclosure',
      'Confirm that document text may be sent to the AI provider (required with --ai)',
    )
    .option('--expected-provider <provider>', 'Provider whose disclosure you confirmed')
    .option('--expected-base-url <url>', 'Endpoint whose disclosure you confirmed (empty for mock)')
    .option('--expected-model <model>', 'Model whose disclosure you confirmed (mock for mock)')
    .option('--json', 'Output as JSON')
    .action(
      async (caseId: string, options: DraftConfirmation & { ai?: boolean; json?: boolean }) => {
        const mode = outputMode(program, { json: options.json });
        const db = openDb();
        try {
          let dossier;
          if (options.ai) {
            warnLocalhostProxy(currentLaunchDestination(db).baseUrl);
            await requireDraftDisclosure(db, caseId, options);
            printLines(mode, [`Running AI extraction for case ${caseId}…`]);
            dossier = await workspace.draftDossierWithAi(db, caseId, {
              providerDisclosureConfirmed: true,
              expectedProvider: options.expectedProvider,
              expectedBaseUrl: options.expectedBaseUrl,
              expectedModel: options.expectedModel,
            });
          } else {
            dossier = await workspace.draftDossierLocally(db, caseId);
          }

          printDocument(mode, dossier);
          printLines(mode, dossierDraftLines(dossier));
          emitEvent(mode, 'dossier_draft', {
            case_id: caseId,
            facts_length: dossier.facts.length,
            issues_length: dossier.issues.length,
            timeline_length: dossier.timeline.length,
          });
        } catch (err) {
          fail(mode, err);
        } finally {
          closeDb();
        }
      },
    );
}
