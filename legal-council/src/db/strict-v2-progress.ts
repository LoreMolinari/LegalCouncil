import type Database from 'better-sqlite3';
import { decodeCanonicalBlob } from './strict-v2-canonical.js';

export interface StrictV2ProgressRow {
  revision: number;
  generation: number | null;
  kind: string;
  childId: string | null;
  envelope: unknown;
  cost: {
    timestamp: string;
    provider: string;
    model: string;
    cost_usd: number;
    input_tokens: number | null;
    output_tokens: number | null;
    total_tokens: number | null;
  } | null;
}

type Row = {
  root_revision: number;
  generation: number | null;
  operation_type: string;
  child_id: string | null;
  arguments_bytes: Buffer;
  arguments_sha256: string;
  cost_id: string | null;
  timestamp: string | null;
  provider: string | null;
  model: string | null;
  cost_usd: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
};

/** Reads a committed journal prefix with its atomically published cost rows. */
export function readStrictV2Progress(
  db: Database.Database,
  rootId: string,
  afterRevision: number,
): StrictV2ProgressRow[] {
  if (db.inTransaction) throw new Error('Strict v2 progress requires a committed read');
  const rows = db
    .prepare(
      `SELECT j.root_revision, j.generation, j.operation_type, j.child_id,
        j.arguments_bytes, j.arguments_sha256, c.id AS cost_id, c.timestamp, c.provider,
        c.model, c.cost_usd, c.input_tokens, c.output_tokens, c.total_tokens
       FROM strict_v2_journal j
       LEFT JOIN strict_v2_call_receipts r ON r.operation_id = j.operation_id
         AND r.phase IN ('success', 'failure')
       LEFT JOIN cost_events c ON c.id = r.call_id AND c.run_id = r.child_id
       WHERE j.root_id = ? AND j.root_revision > ?
       ORDER BY j.root_revision`,
    )
    .all(rootId, afterRevision) as Row[];
  return rows.map((row) => {
    if (
      row.cost_id !== null &&
      (typeof row.timestamp !== 'string' ||
        typeof row.provider !== 'string' ||
        typeof row.model !== 'string' ||
        typeof row.cost_usd !== 'number' ||
        !Number.isFinite(row.cost_usd) ||
        row.cost_usd < 0)
    )
      throw new Error('Invalid strict v2 progress cost');
    return {
      revision: row.root_revision,
      generation: row.generation,
      kind: row.operation_type,
      childId: row.child_id,
      envelope: decodeCanonicalBlob(row.arguments_bytes, row.arguments_sha256),
      cost:
        row.cost_id === null
          ? null
          : {
              timestamp: row.timestamp!,
              provider: row.provider!,
              model: row.model!,
              cost_usd: row.cost_usd!,
              input_tokens: row.input_tokens,
              output_tokens: row.output_tokens,
              total_tokens: row.total_tokens,
            },
    };
  });
}
