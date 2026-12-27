import type Database from 'better-sqlite3';

export function foreignKeyViolationCounts(db: Database.Database): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of db.pragma('foreign_key_check') as Array<{ table: string; parent: string }>) {
    const group = `${row.table} -> ${row.parent}`;
    counts.set(group, (counts.get(group) ?? 0) + 1);
  }
  return counts;
}
