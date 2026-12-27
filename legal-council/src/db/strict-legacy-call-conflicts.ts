import type Database from 'better-sqlite3';

/** Called inside the dispatch write transaction; any legacy use of an ID conflicts. */
export function checkLegacyCallConflicts(db: Database.Database, callId: string): void {
  for (const table of ['calls', 'call_receipts'] as const) {
    const exists = db
      .prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = ?")
      .get(table);
    if (!exists) continue;
    if (db.prepare(`SELECT 1 FROM main.${table} WHERE call_id = ? LIMIT 1`).get(callId)) {
      throw new Error(
        `Legacy ${table === 'calls' ? 'call' : 'call receipt'} conflict blocks strict dispatch`,
      );
    }
  }
}
