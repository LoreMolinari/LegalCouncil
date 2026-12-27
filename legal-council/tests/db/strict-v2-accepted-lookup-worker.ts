import Database from 'better-sqlite3';
import { reconcileStrictV2AcceptedEvidence } from '../../src/db/strict-v2-accepted-provenance.js';

const [path, approval] = process.argv.slice(2);
const db = new Database(path, { fileMustExist: true, readonly: true });
try {
  process.stdout.write(JSON.stringify(reconcileStrictV2AcceptedEvidence(db, JSON.parse(approval))));
} finally {
  db.close();
}
