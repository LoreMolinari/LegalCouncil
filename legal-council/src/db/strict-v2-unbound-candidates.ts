import type Database from 'better-sqlite3';

export function listStrictV2UnboundCandidates(db: Database.Database): string[] {
  const rows = db
    .prepare(
      `SELECT root.root_id FROM main.strict_v2_roots root
       JOIN main.strict_v2_attempts attempt ON attempt.root_id = root.root_id
         AND attempt.generation = root.active_generation
       JOIN main.strict_v2_parent_provenance provenance ON provenance.root_id = attempt.root_id
         AND provenance.generation = attempt.generation
       JOIN main.runs run ON run.id = root.root_id
       WHERE attempt.state = 'unbound' AND run.status = 'running'
         AND run.parent_run_id IS NULL`,
    )
    .all() as { root_id: string }[];
  return rows.map(({ root_id: rootId }) => rootId);
}
