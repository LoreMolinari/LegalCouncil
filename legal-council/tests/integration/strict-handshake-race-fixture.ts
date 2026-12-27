import type Database from 'better-sqlite3';
import { canonicalJson, canonicalJsonSha256 } from '../../src/db/strict-integrity.js';

// Extend the manually seeded v1 fixture before dispatch. No admission is exercised here.
export function addSibling(db: Database.Database): void {
  db.exec(
    "INSERT INTO runs (id, case_id, status, parent_run_id, cost_cap_usd) VALUES ('sibling', 'case', 'running', 'root', 10)",
  );
  const snapshotJson = db.prepare('SELECT snapshot_json FROM strict_runs').pluck().get();
  const checkpointJson = db.prepare('SELECT checkpoint_json FROM strict_checkpoints').pluck().get();
  if (typeof snapshotJson !== 'string' || typeof checkpointJson !== 'string')
    throw new Error('Missing fixture data');
  const snapshot = JSON.parse(snapshotJson);
  snapshot.children.push({ id: 'sibling', case_id: 'case' });
  const checkpoint = { ...JSON.parse(checkpointJson), childId: 'sibling' };
  db.prepare('UPDATE strict_runs SET snapshot_json = ?, snapshot_sha256 = ?').run(
    canonicalJson(snapshot),
    canonicalJsonSha256(snapshot),
  );
  db.prepare('INSERT INTO strict_checkpoints VALUES (?, ?, 1, 1, ?, ?)').run(
    'sibling',
    'root',
    canonicalJson(checkpoint),
    canonicalJsonSha256(checkpoint),
  );
}
