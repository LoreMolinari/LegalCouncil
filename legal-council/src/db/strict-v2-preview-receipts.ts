import type { collectStrictV2RawHistory } from './strict-v2-history.js';

export function checkExperimentalReceiptConsistency(
  raw: ReturnType<typeof collectStrictV2RawHistory>,
): void {
  for (const decision of raw.decisions) {
    if (decision.decision !== 'accepted') continue;
    const resumes = raw.journal.filter(
      (row) =>
        (row.operation_type === 'resume' || row.operation_type === 'resume_admitted') &&
        row.root_id === decision.root_id &&
        row.generation === decision.generation,
    );
    if (
      decision.code !== 'accepted' ||
      resumes.length !== 1 ||
      resumes[0].created_at !== decision.decided_at
    )
      throw new Error('Inconsistent experimental admission receipt');
  }
}
