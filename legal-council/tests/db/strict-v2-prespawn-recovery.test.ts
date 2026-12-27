import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { sumRunningCaps } from '../../src/db/runs.js';
import {
  lookupStrictV2AtomicDecision,
  STRICT_V2_ACCEPTED_RECEIPT_SQL,
} from '../../src/db/strict-v2-accepted-receipt.js';
import { claimStrictV2Execution } from '../../src/db/strict-v2-execution-claim.js';
import { claimStrictV2Parent } from '../../src/db/strict-v2-parent-claim.js';
import { admitStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-admission.js';
import { bindStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-binding.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { recoverStrictV2UnboundAdmission } from '../../src/services/strict-v2-prespawn-recovery.js';
import { recoverOrphanedRuns } from '../../src/services/run-recovery.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { recoverStrictV2UnboundAdmissions } from '../../src/services/strict-v2-startup-recovery.js';
import { assertAdmissionSchema } from '../../src/db/strict-v2-admission-schema.js';
import { strictV2SettlementBaseSchemaValid } from '../../src/db/strict-v2-settlement-schema.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from './strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const inputs = {
  compatibility: {
    engineRevision: 'strict-worker-v1' as const,
    pricingVersion: 'token-v1' as const,
    credentialScope: 'account:1',
  },
  validate: validateStrictV2History,
  generations: { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
  validateGenerations: validateStrictV2GenerationPolicy,
};

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const crashWorker = fileURLToPath(
  new URL('./strict-v2-prespawn-recovery-crash-worker.ts', import.meta.url),
);

function admitted(path: string, proven: boolean, suffix = '') {
  const { db, input } = strictV2InitialFixture(path, suffix);
  const rootId = input.snapshot.run.root.id;
  publishAcceptedActorHistory(db, input);
  const preview = previewStrictV2(
    db,
    rootId,
    inputs.compatibility,
    inputs.validate,
    readStrictV2AdmissionBudget,
    inputs.generations,
    inputs.validateGenerations,
  );
  const approval = {
    version: 2 as const,
    rootId,
    requestId: 'request',
    previewToken: preview.previewToken,
    approvedCapUsd: 2,
    confirmCost: true as const,
    acknowledgeUncertainCharges: true as const,
  };
  const claim = proven ? claimStrictV2Parent(db, rootId) : undefined;
  try {
    const result = admitStrictV2Prespawn(
      db,
      approval,
      { ...inputs, parentClaim: claim },
      readStrictV2AdmissionBudget,
    );
    if (result.replayed || !result.capability) throw new Error('Expected accepted admission');
    return { db, approval, result };
  } finally {
    claim?.release();
  }
}

function evidence(db: Database.Database) {
  return Object.fromEntries(
    [
      'runs',
      'strict_v2_roots',
      'strict_v2_attempts',
      'strict_v2_spawn_capabilities',
      'strict_v2_spawn_capability_bindings',
      'strict_v2_parent_provenance',
      'strict_v2_journal',
      'strict_v2_operation_receipts',
      'strict_v2_resume_decisions',
      'strict_v2_accepted_provenance',
    ].map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]),
  );
}

describe('strict v2 unbound admission recovery', () => {
  it.each([
    "UPDATE _migrations SET checksum = 'invalid' WHERE version = 19",
    'DELETE FROM _migrations WHERE version = 19',
    'DELETE FROM _migrations WHERE version = 18',
    "INSERT INTO _migrations (version, checksum) VALUES (20, 'future')",
    'DROP TABLE strict_v2_generation_pricing_evidence',
    'DROP TRIGGER strict_v2_generation_pricing_evidence_no_delete',
    'CREATE TEMP TABLE strict_v2_generation_pricing_evidence (id TEXT)',
  ])('fails closed on damaged current schema: %s', (damage) => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-prespawn-damaged-'));
    const { db } = admitted(join(directory, 'history.sqlite'), true);
    try {
      const before = evidence(db);
      db.exec(damage);
      expect(() => db.transaction(() => assertAdmissionSchema(db)).deferred()).toThrow(
        'Strict v2 admission schema unavailable or invalid',
      );
      expect(db.transaction(() => strictV2SettlementBaseSchemaValid(db)).deferred()).toBe(false);
      expect(() => recoverStrictV2UnboundAdmission(db, 'root')).toThrow();
      expect(evidence(db)).toEqual(before);
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('recovers a proven admission through the normal recovery entry point', () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-prespawn-startup-'));
    const { db, approval } = admitted(join(directory, 'history.sqlite'), true);
    try {
      const receipt = lookupStrictV2AtomicDecision(db, 'root', approval.requestId);
      expect(recoverOrphanedRuns(db, new LaunchRegistry())).toBe(0);
      expect(
        db.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
      ).toBe('abandoned');
      expect(lookupStrictV2AtomicDecision(db, 'root', approval.requestId)).toEqual(receipt);
      expect(sumRunningCaps(db)).toBe(2);
      expect(recoverOrphanedRuns(db, new LaunchRegistry())).toBe(0);
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('defers active or claimed attempts without changing evidence', () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-prespawn-startup-busy-'));
    const { db } = admitted(join(directory, 'history.sqlite'), true);
    const registry = new LaunchRegistry();
    const warnings: unknown[] = [];
    try {
      const before = evidence(db);
      const done = Promise.resolve();
      registry.register('root', { done, stopGracefully() {} });
      recoverStrictV2UnboundAdmissions(db, registry, (warning) => warnings.push(warning));
      expect(warnings).toEqual([]);
      registry.unregister('root', done);
      for (const acquire of [claimStrictV2Parent, claimStrictV2Execution]) {
        const claim = acquire(db, 'root');
        try {
          recoverStrictV2UnboundAdmissions(db, registry, (warning) => warnings.push(warning));
          expect(evidence(db)).toEqual(before);
        } finally {
          claim.release();
        }
      }
      expect(warnings).toHaveLength(2);
      expect(sumRunningCaps(db)).toBe(2);
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(['busy', 'corrupt'] as const)(
    'continues recovering other roots when one candidate is %s',
    (mode) => {
      const directory = mkdtempSync(join(tmpdir(), 'lc-prespawn-startup-isolation-'));
      const path = join(directory, 'history.sqlite');
      const first = admitted(path, true);
      const second = admitted(path, true, '-second');
      const warnings: { rootId?: string; error: unknown }[] = [];
      const claim = mode === 'busy' ? claimStrictV2Parent(first.db, 'root') : undefined;
      try {
        const receipt = lookupStrictV2AtomicDecision(
          first.db,
          'root-second',
          second.approval.requestId,
        );
        if (mode === 'corrupt') {
          first.db.exec('DROP TRIGGER strict_v2_accepted_provenance_no_update');
          first.db
            .prepare(
              'UPDATE strict_v2_accepted_provenance SET receipt_sha256 = ? WHERE root_id = ?',
            )
            .run('0'.repeat(64), 'root');
          const trigger = STRICT_V2_ACCEPTED_RECEIPT_SQL.match(
            /CREATE TRIGGER strict_v2_accepted_provenance_no_update[\s\S]*?END;/,
          );
          if (!trigger) throw new Error('Missing accepted provenance trigger');
          first.db.exec(trigger[0]);
        }
        recoverStrictV2UnboundAdmissions(first.db, new LaunchRegistry(), (warning) =>
          warnings.push(warning),
        );
        const attempts = first.db
          .prepare(
            'SELECT root_id, state FROM strict_v2_attempts WHERE generation = 2 ORDER BY root_id',
          )
          .all();
        expect(attempts).toEqual([
          { root_id: 'root', state: 'unbound' },
          { root_id: 'root-second', state: 'abandoned' },
        ]);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]?.rootId).toBe('root');
        expect(sumRunningCaps(first.db)).toBe(4);
        expect(
          lookupStrictV2AtomicDecision(first.db, 'root-second', second.approval.requestId),
        ).toEqual(receipt);
      } finally {
        claim?.release();
        second.db.close();
        first.db.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it('leaves unproven admissions untouched and reports unavailable discovery', () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-prespawn-startup-old-'));
    const { db } = admitted(join(directory, 'history.sqlite'), false);
    const warnings: unknown[] = [];
    try {
      const before = evidence(db);
      recoverStrictV2UnboundAdmissions(db, new LaunchRegistry(), (warning) =>
        warnings.push(warning),
      );
      expect(evidence(db)).toEqual(before);
      expect(warnings).toEqual([]);
      db.exec('DROP TABLE strict_v2_parent_provenance');
      recoverStrictV2UnboundAdmissions(db, new LaunchRegistry(), (warning) =>
        warnings.push(warning),
      );
      expect(warnings).toHaveLength(1);
      expect(sumRunningCaps(db)).toBe(2);
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(['unproven', 'wrong-request', 'wrong-time', 'invalid-receipt'] as const)(
    'refuses %s without altering evidence or releasing the reservation',
    (mode) => {
      const directory = mkdtempSync(join(tmpdir(), 'lc-prespawn-recovery-'));
      const { db } = admitted(join(directory, 'history.sqlite'), mode !== 'unproven');
      try {
        if (mode === 'wrong-request' || mode === 'wrong-time') {
          db.exec('DROP TRIGGER strict_v2_parent_provenance_no_update');
          db.exec(
            mode === 'wrong-request'
              ? "UPDATE strict_v2_parent_provenance SET request_id = 'other'"
              : "UPDATE strict_v2_parent_provenance SET created_at = 'other'",
          );
          db.exec(`CREATE TRIGGER strict_v2_parent_provenance_no_update
            BEFORE UPDATE ON strict_v2_parent_provenance
            BEGIN SELECT RAISE(ABORT, 'strict v2 parent provenance is append-only'); END`);
        }
        if (mode === 'invalid-receipt') {
          db.exec('DROP TRIGGER strict_v2_accepted_provenance_no_update');
          db.exec(`UPDATE strict_v2_accepted_provenance SET receipt_sha256 = '${'0'.repeat(64)}'`);
          db.exec(`CREATE TRIGGER strict_v2_accepted_provenance_no_update
            BEFORE UPDATE ON strict_v2_accepted_provenance
            BEGIN SELECT RAISE(ABORT, 'strict v2 accepted provenance is append-only'); END`);
        }
        const before = evidence(db);
        expect(() => recoverStrictV2UnboundAdmission(db, 'root')).toThrow();
        expect(evidence(db)).toEqual(before);
        expect(sumRunningCaps(db)).toBe(2);
      } finally {
        db.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it('revokes the old capability while preserving the accepted receipt and reservation', () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-prespawn-recovery-'));
    const { db, approval, result } = admitted(join(directory, 'history.sqlite'), true);
    try {
      const receipt = lookupStrictV2AtomicDecision(db, 'root', approval.requestId);
      expect(recoverStrictV2UnboundAdmission(db, 'root')).toBe(2);
      expect(lookupStrictV2AtomicDecision(db, 'root', approval.requestId)).toEqual(receipt);
      expect(sumRunningCaps(db)).toBe(2);
      const claim = claimStrictV2Execution(db, 'root');
      try {
        expect(() =>
          bindStrictV2Prespawn(
            db,
            {
              rootId: 'root',
              generation: 2,
              capability: result.capability!,
              processIdentity: 'late-child',
            },
            claim,
          ),
        ).toThrow(/unbound/);
      } finally {
        claim.release();
      }
      expect(
        db.prepare('SELECT count(*) FROM strict_v2_spawn_capability_bindings').pluck().get(),
      ).toBe(0);
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(['commit', 'crash'] as const)(
    'excludes a competing recovery while another owns both claims, then handles its %s',
    async (outcome) => {
      const directory = mkdtempSync(join(tmpdir(), 'lc-prespawn-recovery-contention-'));
      const path = join(directory, 'history.sqlite');
      const { db, approval } = admitted(path, true);
      const receipt = lookupStrictV2AtomicDecision(db, 'root', approval.requestId);
      const before = evidence(db);
      const mode = outcome === 'commit' ? 'committed' : 'attempt';
      const child = spawn(process.execPath, [viteNode, crashWorker, path, mode], {
        stdio: 'pipe',
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
      const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve, reject) => {
          child.once('error', reject);
          child.once('close', (code, signal) => resolve({ code, signal }));
        },
      );
      try {
        const deadline = Date.now() + 15000;
        while (!stdout.includes('\n')) {
          if (child.exitCode !== null || child.signalCode !== null || Date.now() > deadline)
            throw new Error(`Recovery barrier failed: ${stdout} ${stderr}`);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(stdout).toBe(`${mode}\n`);
        if (outcome === 'crash') {
          expect(() => recoverStrictV2UnboundAdmission(db, 'root')).toThrow(
            'Strict v2 parent claim unavailable',
          );
          expect(evidence(db)).toEqual(before);
        }
        expect(child.kill('SIGKILL')).toBe(true);
        expect(await exit).toEqual({ code: null, signal: 'SIGKILL' });
        if (outcome === 'crash') {
          expect(evidence(db)).toEqual(before);
          expect(recoverStrictV2UnboundAdmission(db, 'root')).toBe(2);
        } else {
          expect(() => recoverStrictV2UnboundAdmission(db, 'root')).toThrow(
            'Strict v2 recoverable unbound generation unavailable',
          );
        }
        expect(
          db.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
        ).toBe('abandoned');
        expect(
          db
            .prepare(
              "SELECT count(*) FROM strict_v2_journal WHERE operation_type = 'resume_abandoned'",
            )
            .pluck()
            .get(),
        ).toBe(1);
        expect(
          db
            .prepare(
              "SELECT count(*) FROM strict_v2_operation_receipts WHERE kind = 'resume_abandoned'",
            )
            .pluck()
            .get(),
        ).toBe(1);
        expect(
          db.prepare('SELECT count(*) FROM strict_v2_spawn_capability_bindings').pluck().get(),
        ).toBe(0);
        expect(lookupStrictV2AtomicDecision(db, 'root', approval.requestId)).toEqual(receipt);
        expect(sumRunningCaps(db)).toBe(2);
        expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(db.pragma('foreign_key_check')).toEqual([]);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await exit.catch(() => undefined);
        db.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    30000,
  );

  it.each(['attempt', 'revision', 'journal', 'receipt', 'committed'])(
    'preserves atomic recovery after process death at %s',
    async (mode) => {
      const directory = mkdtempSync(join(tmpdir(), 'lc-prespawn-recovery-crash-'));
      const path = join(directory, 'history.sqlite');
      const { db, approval } = admitted(path, true);
      const receipt = lookupStrictV2AtomicDecision(db, 'root', approval.requestId);
      const before = evidence(db);
      const child = spawn(process.execPath, [viteNode, crashWorker, path, mode], { stdio: 'pipe' });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
      const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve, reject) => {
          child.once('error', reject);
          child.once('close', (code, signal) => resolve({ code, signal }));
        },
      );
      try {
        const deadline = Date.now() + 15000;
        while (!stdout.includes('\n')) {
          if (child.exitCode !== null || child.signalCode !== null || Date.now() > deadline)
            throw new Error(`Recovery barrier failed: ${stdout} ${stderr}`);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(stdout).toBe(`${mode}\n`);
        expect(child.kill('SIGKILL')).toBe(true);
        expect(await exit).toEqual({ code: null, signal: 'SIGKILL' });
        if (mode === 'committed') {
          expect(
            db.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
          ).toBe('abandoned');
          expect(() => recoverStrictV2UnboundAdmission(db, 'root')).toThrow();
        } else {
          expect(evidence(db)).toEqual(before);
          expect(recoverStrictV2UnboundAdmission(db, 'root')).toBe(2);
        }
        expect(lookupStrictV2AtomicDecision(db, 'root', approval.requestId)).toEqual(receipt);
        expect(sumRunningCaps(db)).toBe(2);
        expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(db.pragma('foreign_key_check')).toEqual([]);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await exit.catch(() => undefined);
        db.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    30000,
  );
});
