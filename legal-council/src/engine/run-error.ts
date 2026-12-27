import type { RunConfig, RunResult, TranscriptEntry } from '../types/engine.js';
import { redactForStorage } from '../core/redact.js';
import type { CostTracker } from './transcript-writer.js';

export function errorResult(
  config: RunConfig,
  transcript: TranscriptEntry[],
  error: string,
  costs: CostTracker,
): RunResult {
  const safeError = redactForStorage(error);
  return {
    run_id: config.id,
    status: 'errored',
    error: safeError,
    transcript,
    sentenza: {
      run_id: config.id,
      procedure_id: config.procedure_id,
      fatti: `Errore: ${safeError}`,
      diritto: '',
      motivazione: '',
      dispositivo: '',
      normalized_outcome: 'partial',
      labelled_simulata: true,
    },
    cost_events: costs.getEvents(config.id),
    total_spend_usd: costs.getRunSpend(config.id),
  };
}
