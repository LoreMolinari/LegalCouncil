import { writeSync } from 'node:fs';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { abandonStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-abandon.js';
import { admitStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-admission.js';
import { bindStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-binding.js';
import { claimStrictV2Execution } from '../../src/db/strict-v2-execution-claim.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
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
    condition: "NEW.id = 'root' AND NEW.status = 'running'",
  },
  attempt: {
    event: 'INSERT',
    table: 'strict_v2_attempts',
    condition: 'NEW.generation = 2',
  },
  root: {
    event: 'UPDATE',
    table: 'strict_v2_roots',
    condition: 'NEW.active_generation = 2',
  },
  capability: {
    event: 'INSERT',
    table: 'strict_v2_spawn_capabilities',
    condition: 'NEW.generation = 2',
  },
  provenance: {
    event: 'INSERT',
    table: 'strict_v2_accepted_provenance',
    condition: '1',
  },
  journal: {
    event: 'INSERT',
    table: 'strict_v2_journal',
    condition: "NEW.operation_type = 'resume_admitted'",
  },
  operation: {
    event: 'INSERT',
    table: 'strict_v2_operation_receipts',
    condition: "NEW.kind = 'resume_admitted'",
  },
  revision: {
    event: 'UPDATE',
    table: 'strict_v2_roots',
    condition: 'NEW.root_revision = OLD.root_revision + 1 AND NEW.active_generation = 2',
  },
  decision: {
    event: 'INSERT',
    table: 'strict_v2_resume_decisions',
    condition: "NEW.request_id = 'request'",
  },
  abandon: {
    event: 'INSERT',
    table: 'strict_v2_operation_receipts',
    condition: "NEW.kind = 'resume_abandoned'",
  },
  'bind-attempt': {
    event: 'UPDATE',
    table: 'strict_v2_attempts',
    condition: "NEW.generation = 2 AND NEW.state = 'active'",
  },
  'bind-owner': {
    event: 'UPDATE',
    table: 'runs',
    condition: "NEW.id = 'root' AND NEW.owner_pid IS NOT NULL",
  },
  'bind-evidence': {
    event: 'INSERT',
    table: 'strict_v2_spawn_capability_bindings',
    condition: 'NEW.generation = 2',
  },
  'bind-revision': {
    event: 'UPDATE',
    table: 'strict_v2_roots',
    condition: 'NEW.active_generation = 2 AND NEW.root_revision = OLD.root_revision + 1',
  },
  'bind-journal': {
    event: 'INSERT',
    table: 'strict_v2_journal',
    condition: "NEW.operation_type = 'resume_bound'",
  },
  'bind-receipt': {
    event: 'INSERT',
    table: 'strict_v2_operation_receipts',
    condition: "NEW.kind = 'resume_bound'",
  },
};
const point = points[mode];
if (point) {
  db.function('prespawn_crash_point', () => {
    block();
    return 0;
  });
  db.exec(`CREATE TEMP TRIGGER prespawn_crash AFTER ${point.event} ON main.${point.table}
    WHEN ${point.condition} BEGIN SELECT prespawn_crash_point(); END`);
}
if (mode.startsWith('bind-')) {
  const claim = claimStrictV2Execution(db, 'root');
  bindStrictV2Prespawn(
    db,
    { rootId: 'root', generation: 2, capability: previewToken, processIdentity: 'crash-child' },
    claim,
  );
  if (mode === 'bind-committed') block();
  throw new Error(`Crash point not reached: ${mode}`);
} else if (mode === 'abandon') {
  abandonStrictV2Prespawn(db, 'root', 2);
} else {
  admitStrictV2Prespawn(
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
      generations: { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
      validateGenerations: validateStrictV2GenerationPolicy,
    },
    readStrictV2AdmissionBudget,
  );
}
if (mode !== 'committed') throw new Error(`Crash point not reached: ${mode}`);
block();
