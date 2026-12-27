import { writeSync } from 'node:fs';
import Database from 'better-sqlite3';
import { canonicalJson } from '../../src/db/strict-v2-canonical.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { bootstrapValidatedStrictV2Launch } from '../../src/services/strict-v2-bootstrap.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const [path, mode] = process.argv.slice(2);
if (!path || !mode) throw new Error('Expected database and crash mode');

if (mode === 'fixture') {
  const { db, input } = strictV2InitialFixture(path);
  const root = input.snapshot.run.root;
  db.exec("DELETE FROM runs WHERE id = 'child'; DELETE FROM runs WHERE id = 'root'");
  db.prepare(
    `INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs, axes_json,
       profile_json, cost_estimate_usd, cost_cap_usd)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
  db.close();
  process.exit(0);
}

const db = new Database(path, { fileMustExist: true });
prepareStrictV2Writer(db);

function block(): void {
  writeSync(1, `${mode}\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

const triggers: Record<string, string> = {
  reservation: "AFTER UPDATE OF status ON main.runs WHEN NEW.id = 'root'",
  child: "AFTER INSERT ON main.runs WHEN NEW.parent_run_id = 'root'",
  root: "AFTER INSERT ON main.strict_v2_roots WHEN NEW.root_id = 'root'",
  attempt: "AFTER INSERT ON main.strict_v2_attempts WHEN NEW.root_id = 'root'",
  checkpoint: "AFTER INSERT ON main.strict_v2_checkpoints WHEN NEW.root_id = 'root'",
  journal: "AFTER INSERT ON main.strict_v2_journal WHEN NEW.root_id = 'root'",
  receipt: "AFTER INSERT ON main.strict_v2_operation_receipts WHEN NEW.root_id = 'root'",
};

if (mode !== 'committed') {
  const trigger = triggers[mode];
  if (!trigger) throw new Error('Unknown crash mode');
  db.function('crash_point', () => {
    block();
    return 0;
  });
  db.exec(`CREATE TEMP TRIGGER crash_point ${trigger} BEGIN SELECT crash_point(); END`);
}

const fixture = strictV2InitialFixture();
const input = fixture.input;
fixture.db.close();
input.snapshot.run.children[0] = { ...input.snapshot.run.root, id: 'root-1' };
input.checkpoints[0].childId = 'root-1';
bootstrapValidatedStrictV2Launch(
  db,
  {
    snapshot: input.snapshot,
    checkpoints: input.checkpoints,
    owner: { pid: process.pid, processIdentity: 'bootstrap-owner', handshakeId: 'bootstrap-nonce' },
  },
  () => 2,
);
block();
