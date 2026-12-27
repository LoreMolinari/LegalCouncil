import { createHash } from 'node:crypto';
import type { Dossier } from '../db/types.js';

export function fingerprintLaunchDossier(dossier: Dossier): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        dossier.id,
        dossier.case_id,
        dossier.facts,
        dossier.issues,
        dossier.timeline,
        dossier.finalized,
      ]),
    )
    .digest('hex');
}
