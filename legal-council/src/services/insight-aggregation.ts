// ─── Multi-Run Aggregation ──────────────────────────────────────────────────
// Reads the simulated sub-runs of a case and normalizes their outcomes. The stored
// run_outcomes row is authoritative; transcript text is the fallback for runs recorded before
// run_outcomes existed.

import type Database from 'better-sqlite3';
import { getCaseById } from '../db/cases.js';
import { getStoredOutcome, listRuns } from '../db/runs.js';
import { listAiTranscripts } from '../db/transcripts.js';
import type { Run } from '../db/types.js';
import type { AggregationState, RunOutcomeRecord } from '../core/insights/types.js';
import {
  classifyDispositivo,
  outcomeForRole,
  type ClassifiedOutcome,
} from '../engine/outcome-classifier.js';

/**
 * Stored labels are oriented to the claim or accusation, as the engine records them; any other
 * label is classified from the outcome text. Both are then turned to the case's side.
 */
const CLASSIFIED_OUTCOMES: readonly ClassifiedOutcome[] = ['favourable', 'partial', 'unfavourable'];

/**
 * Aggregate the completed simulated sub-runs of a case. Only sub-runs of `parentRunIds` are
 * read when given; otherwise every run of the case.
 */
export function aggregateRuns(
  db: Database.Database,
  caseId: string,
  options: { parentRunIds?: readonly string[] } = {},
): AggregationState {
  // Transcripts belong to simulated sub-runs; the parent row has none.
  const parents = options.parentRunIds ? new Set(options.parentRunIds) : undefined;
  const role = getCaseById(db, caseId)?.role ?? 'attore';
  const runs = listRuns(db, caseId, { status: 'completed' }).filter(
    (run) => run.parent_run_id != null && (!parents || parents.has(run.parent_run_id)),
  );

  const outcomes: RunOutcomeRecord[] = [];
  const outcomeDistribution: Record<string, number> = {};
  let totalSpend = 0;

  for (const run of runs) {
    const stored = getStoredOutcome(db, run.id);
    const sentenza = stored
      ? { dispositivo: stored.dispositivo, diritto: stored.diritto }
      : extractSentenzaFromTranscripts(db, run);
    if (!sentenza) continue;
    const claimOutcome: ClassifiedOutcome =
      stored && isClassifiedOutcome(stored.normalized_outcome)
        ? stored.normalized_outcome
        : classifyDispositivo(sentenza.dispositivo);
    const normalized = outcomeForRole(claimOutcome, role);
    const runCost = stored?.total_spend_usd ?? 0;

    outcomes.push({
      runId: run.id,
      normalized,
      dispositivo: sentenza.dispositivo,
      diritto: sentenza.diritto,
      runCost,
    });
    outcomeDistribution[normalized] = (outcomeDistribution[normalized] ?? 0) + 1;
    totalSpend += runCost;
  }

  return { outcomes, runCount: outcomes.length, totalSpend, outcomeDistribution };
}

function isClassifiedOutcome(value: string): value is ClassifiedOutcome {
  return (CLASSIFIED_OUTCOMES as readonly string[]).includes(value);
}

/**
 * Dispositivo and diritto from the transcripts of a run without a stored outcome. Uses the last
 * ruling transcript; with no ruling, the last transcript of any kind is the dispositivo.
 */
function extractSentenzaFromTranscripts(
  db: Database.Database,
  run: Run,
): { dispositivo: string; diritto: string } | undefined {
  const transcripts = listAiTranscripts(db, run.id).filter((entry) => entry.content.trim());
  const last = transcripts.at(-1);
  if (!last) return undefined;
  const lastRuling = transcripts.filter((t) => t.act_type === 'ruling').at(-1);
  if (!lastRuling) return { dispositivo: last.content, diritto: '' };

  // Best-effort section parsing of the ruling text.
  const content = lastRuling.content;
  const dirittoMatch = content.match(
    /(?:diritto|motivazione|considera)[:\s]*([\s\S]*?)(?=(?:dispositivo|$))/i,
  );
  const dispositivoMatch = content.match(/(?:dispositivo|p.q.m.|decide)[:\s]*([\s\S]*)/i);

  return {
    dispositivo: dispositivoMatch?.[1]?.trim() ?? content,
    diritto: dirittoMatch?.[1]?.trim() ?? '',
  };
}
