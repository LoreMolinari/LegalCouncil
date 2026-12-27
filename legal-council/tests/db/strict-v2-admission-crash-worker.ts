import { writeSync } from 'node:fs';
import Database from 'better-sqlite3';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const [path, mode, previewToken] = process.argv.slice(2);
if (!path || !mode || !previewToken) throw new Error('Missing crash worker arguments');

const db = new Database(path);
prepareStrictV2Writer(db);

function block(): void {
  writeSync(1, `${mode}\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

const points: Record<string, { event: string; table: string; condition: string }> = {
  reservation: {
    event: 'UPDATE',
    table: 'runs',
    condition: "OLD.id = 'root' AND OLD.status = 'errored' AND NEW.status = 'running'",
  },
  owner: {
    event: 'UPDATE',
    table: 'runs',
    condition: "NEW.id = 'root' AND NEW.status = 'running' AND NEW.owner_pid IS NOT OLD.owner_pid",
  },
  attempt: {
    event: 'INSERT',
    table: 'strict_v2_attempts',
    condition: "NEW.root_id = 'root' AND NEW.generation = 2",
  },
  generation: {
    event: 'UPDATE',
    table: 'strict_v2_roots',
    condition: "NEW.root_id = 'root' AND NEW.active_generation = 2 AND OLD.active_generation = 1",
  },
  revision: {
    event: 'UPDATE',
    table: 'strict_v2_roots',
    condition: "NEW.root_id = 'root' AND NEW.root_revision = OLD.root_revision + 1",
  },
  journal: {
    event: 'INSERT',
    table: 'strict_v2_journal',
    condition: "NEW.operation_type = 'resume'",
  },
  operation: {
    event: 'INSERT',
    table: 'strict_v2_operation_receipts',
    condition: "NEW.kind = 'resume'",
  },
  decision: {
    event: 'INSERT',
    table: 'strict_v2_resume_decisions',
    condition: "NEW.decision = 'accepted'",
  },
};

if (mode !== 'committed') {
  const point = points[mode];
  if (!point) throw new Error(`Unknown crash point: ${mode}`);
  db.function('admission_crash_point', () => {
    block();
    return 0;
  });
  db.exec(
    `CREATE TEMP TRIGGER admission_crash AFTER ${point.event} ON main.${point.table}
     WHEN ${point.condition} BEGIN SELECT admission_crash_point(); END`,
  );
}

admitExperimentalStrictV2(
  db,
  {
    version: 2,
    rootId: 'root',
    requestId: 'request',
    previewToken,
    approvedCapUsd: 2,
    confirmCost: true,
    acknowledgeUncertainCharges: true,
  },
  {
    compatibility: {
      engineRevision: 'strict-worker-v1',
      pricingVersion: 'token-v1',
      credentialScope: 'account:1',
    },
    validate: validateStrictV2History,
    generations: {
      replay: replayStrictV2Generations,
      verify: verifyStrictV2GenerationHistory,
    },
    owner: { processIdentity: 'crash-owner', handshakeNonceId: 'crash-nonce' },
    operationId: 'crash-resume',
  },
  readStrictV2AdmissionBudget,
);
if (mode !== 'committed') throw new Error(`Crash point not reached: ${mode}`);
block();
