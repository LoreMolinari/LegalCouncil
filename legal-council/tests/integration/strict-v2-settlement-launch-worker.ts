import { existsSync, writeFileSync, writeSync } from 'node:fs';
import Database from 'better-sqlite3';
import { canonicalJson } from '../../src/db/strict-v2-canonical.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { bootstrapValidatedStrictV2Launch } from '../../src/services/strict-v2-bootstrap.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const [path, mode, ready, start] = process.argv.slice(2);
if (!path || !mode || !ready || !start) throw new Error('Missing worker arguments');

const fixture = strictV2InitialFixture();
const input = fixture.input;
fixture.db.close();
const root = input.snapshot.run.root;
root.id = 'other';
input.snapshot.run.children[0] = { ...root, id: 'other-1' };
input.checkpoints[0].childId = 'other-1';
const db = new Database(path, { fileMustExist: true, timeout: 10000 });
prepareStrictV2Writer(db);

if (mode === 'fixture') {
  db.prepare(
    `INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs, axes_json,
       profile_json, cost_estimate_usd, cost_cap_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    root.id,
    root.case_id,
    root.procedure_id,
    String(root.procedure_version),
    root.n_runs,
    canonicalJson(root.axes),
    canonicalJson(root.profile),
    root.cost_estimate_usd,
    root.cost_cap_usd,
  );
  const dossier = input.snapshot.run.dossier;
  db.prepare(
    'INSERT INTO dossier (id, case_id, facts, issues, timeline, finalized) VALUES (?, ?, ?, ?, ?, 1)',
  ).run(dossier.id, dossier.case_id, dossier.facts, dossier.issues, dossier.timeline);
} else if (mode === 'launch') {
  writeFileSync(ready, 'ready');
  const deadline = Date.now() + 15000;
  while (!existsSync(start)) {
    if (Date.now() > deadline) throw new Error('Launch barrier timed out');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  writeSync(1, 'attempting\n');
  try {
    bootstrapValidatedStrictV2Launch(
      db,
      {
        snapshot: input.snapshot,
        checkpoints: input.checkpoints,
        owner: { pid: process.pid, processIdentity: 'launch-owner', handshakeId: 'launch-nonce' },
      },
      () => 2,
    );
    writeSync(1, 'accepted\n');
  } catch (error) {
    writeSync(2, error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
} else {
  throw new Error('Unknown worker mode');
}
db.close();
