import { existsSync, writeFileSync, writeSync } from 'node:fs';
import Database from 'better-sqlite3';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const [path, start, ready, requestId, previewToken, , mode] = process.argv.slice(2);
const db = new Database(path, { timeout: 10000 });
prepareStrictV2Writer(db);

function block(): void {
  writeSync(1, `${mode}\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

const points: Record<string, { event: string; table: string; condition: string }> = {
  interruption: {
    event: 'INSERT',
    table: 'strict_v2_journal',
    condition: "NEW.operation_type = 'error'",
  },
  owner: {
    event: 'UPDATE',
    table: 'runs',
    condition: "NEW.id = 'root' AND NEW.owner_pid IS NOT OLD.owner_pid",
  },
  attempt: {
    event: 'INSERT',
    table: 'strict_v2_attempts',
    condition: "NEW.root_id = 'root' AND NEW.generation = 2",
  },
  resume: {
    event: 'INSERT',
    table: 'strict_v2_journal',
    condition: "NEW.operation_type = 'resume'",
  },
  decision: {
    event: 'INSERT',
    table: 'strict_v2_resume_decisions',
    condition: "NEW.decision = 'accepted'",
  },
};

try {
  if (mode && mode !== 'committed') {
    const point = points[mode];
    if (!point) throw new Error(`Unknown crash point: ${mode}`);
    db.function('handoff_crash_point', () => {
      block();
      return 0;
    });
    db.exec(
      `CREATE TEMP TRIGGER handoff_crash AFTER ${point.event} ON main.${point.table}
       WHEN ${point.condition} BEGIN SELECT handoff_crash_point(); END`,
    );
  }
  writeFileSync(ready, 'ready');
  const deadline = Date.now() + 15000;
  while (!existsSync(start)) {
    if (Date.now() > deadline) throw new Error('test barrier timed out');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  const result = admitExperimentalStrictV2(
    db,
    {
      version: 2,
      rootId: 'root',
      requestId,
      previewToken,
      approvedCapUsd: 2,
      confirmCost: true,
      acknowledgeUncertainCharges: true,
    },
    {
      compatibility: {
        engineRevision: 'strict-worker-v1',
        pricingVersion: 'token-v1',
        credentialScope: '',
      },
      validate: validateStrictV2History,
      generations: {
        replay: replayStrictV2Generations,
        verify: verifyStrictV2GenerationHistory,
      },
      owner: { processIdentity: `owner-${requestId}`, handshakeNonceId: `nonce-${requestId}` },
      operationId: `resume-${requestId}`,
    },
    readStrictV2AdmissionBudget,
  );
  if (mode === 'committed') block();
  if (mode) throw new Error(`Crash point not reached: ${mode}`);
  process.stdout.write(JSON.stringify(result));
} catch (error) {
  process.stderr.write(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  db.close();
}
