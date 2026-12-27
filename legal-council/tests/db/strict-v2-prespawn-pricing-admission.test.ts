import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { findGenerationPricingEvidence } from '../../src/db/generation-pricing-evidence.js';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import {
  inspectStrictV2AtomicAcceptedReceipt,
  STRICT_V2_ACCEPTED_RECEIPT_SQL,
} from '../../src/db/strict-v2-accepted-receipt.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { publishStrictV2Drain } from '../../src/db/strict-v2-drain.js';
import { claimStrictV2Execution } from '../../src/db/strict-v2-execution-claim.js';
import { claimStrictV2Parent } from '../../src/db/strict-v2-parent-claim.js';
import { STRICT_V2_PARENT_PROVENANCE_SQL } from '../../src/db/strict-v2-parent-provenance.js';
import { GENERATION_PRICING_EVIDENCE_SQL } from '../../src/db/generation-pricing-evidence-schema.js';
import { recoverExperimentalPricedStrictV2UnboundPrespawn } from '../../src/db/strict-v2-prespawn-recovery.js';
import {
  recoverExperimentalPricedStrictV2UnboundAdmission,
  recoverStrictV2UnboundAdmission,
} from '../../src/services/strict-v2-prespawn-recovery.js';
import { recoverStrictV2UnboundAdmissions } from '../../src/services/strict-v2-startup-recovery.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { appendStrictV2SettlementInterruption } from '../../src/db/strict-v2-settlement-interruption.js';
import { abandonStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-abandon.js';
import { bindStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-binding.js';
import {
  admitExperimentalPricedStrictV2Prespawn,
  admitStrictV2Prespawn,
} from '../../src/db/strict-v2-prespawn-admission.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import {
  createGenerationPricingEvidence,
  validateGenerationPricingEvidence,
} from '../../src/engine/generation-pricing-evidence.js';
import { proposeGenerationPricing } from '../../src/engine/generation-pricing-proposal.js';
import { advanceTurn, completeTurn, turnKey } from '../../src/engine/state-machine.js';
import { estimateHistoricalStrictV2Pricing } from '../../src/engine/strict-v2-pricing.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { save, toMachine } from '../../src/engine/strict-worker-state.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import { adaptExperimentalPersistedGenerationPricing } from '../../src/services/strict-v2-experimental-pricing.js';
import type { ChildCheckpoint } from '../../src/types/run-store.js';
import { strictV2Decode, strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import type { ExperimentalPrespawnPricing } from '../../src/db/strict-v2-prespawn-admission.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from './strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const date = new Date().toISOString().slice(0, 10);
const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const crashWorker = fileURLToPath(
  new URL('./strict-v2-prespawn-recovery-crash-worker.ts', import.meta.url),
);
const compatibility = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};
const inputs = {
  compatibility,
  validate: validateStrictV2History,
  generations: { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
  validateGenerations: validateStrictV2GenerationPolicy,
};
const pricing: ExperimentalPrespawnPricing = {
  propose: (
    snapshot: Parameters<typeof proposeGenerationPricing>[0],
    rootId: string,
    generation: number,
    baseToken: string,
  ) => proposeGenerationPricing(snapshot, rootId, generation, baseToken, date),
  pricing: {
    validateEvidence: (evidence, identity) =>
      validateGenerationPricingEvidence(evidence, identity).ok,
    verify: (history, binding, records) =>
      verifyStrictV2GenerationHistory(history, binding, {
        ...records,
        dates: [],
        verifyDate: () => false,
      }),
    validate: (history, binding, context, records) =>
      validateStrictV2GenerationPolicy(history, binding, context, {
        ...records,
        dates: [],
        verifyDate: () => false,
      }),
  },
};

function fixture(path?: string) {
  const { db, input } = strictV2InitialFixture(path);
  const created = createGenerationPricingEvidence(
    { rootId: 'root', generation: 2 },
    {
      provider: 'openai',
      model: 'gpt-6-astra',
      validFrom: date,
      validThrough: date,
      maxInputTokens: 300_000,
      maxOutputTokens: 10_000,
      cacheMode: 'included-in-input-no-storage',
    },
  );
  if (!created.ok || created.value.kind !== 'catalog-bound') throw new Error('Missing pricing');
  const policy = created.value.policy;
  const frozen = {
    version: 'token-v1' as const,
    inputUsdPerMillion: policy.inputUsdPerMillion,
    outputUsdPerMillion: policy.outputUsdPerMillion,
    policy: JSON.parse(strictV2Encode(policy).json),
  };
  input.snapshot.pricing = frozen;
  input.snapshot.run.pricing = frozen;
  input.snapshot.run.root.started_at = `${date}T00:00:00.000Z`;
  input.snapshot.run.provider.model = policy.model;
  input.snapshot.run.provider.maxTokens = policy.maxOutputTokens;
  publishAcceptedActorHistory(db, input);
  const preview = previewStrictV2(
    db,
    'root',
    compatibility,
    inputs.validate,
    readStrictV2AdmissionBudget,
    inputs.generations,
    inputs.validateGenerations,
  );
  expect(preview.replayValid).toBe(true);
  const proposal = pricing.propose(input.snapshot.run, 'root', 2, preview.previewToken);
  if (!proposal.ok) throw new Error(proposal.reason);
  const approval = {
    version: 2 as const,
    rootId: 'root',
    requestId: 'priced-request',
    previewToken: proposal.previewToken,
    approvedCapUsd: 2,
    confirmCost: true as const,
    acknowledgeUncertainCharges: true as const,
  };
  return { db, approval, proposal };
}

function snapshot(db: ReturnType<typeof fixture>['db']) {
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
      'strict_v2_refusal_provenance',
      'strict_v2_generation_pricing_evidence',
    ].map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]),
  );
}

function admittedForRecovery(path: string, proven = true) {
  const { db, approval } = fixture(path);
  const parent = proven ? claimStrictV2Parent(db, 'root') : undefined;
  try {
    const result = admitExperimentalPricedStrictV2Prespawn(
      db,
      approval,
      { ...inputs, parentClaim: parent },
      pricing,
      readStrictV2AdmissionBudget,
    );
    if (result.replayed || !result.capability) throw new Error('Missing admitted capability');
    return { db, approval, capability: result.capability };
  } finally {
    parent?.release();
  }
}

function restoreTrigger(db: ReturnType<typeof fixture>['db'], sql: string, name: string) {
  const trigger = sql.match(new RegExp(`CREATE TRIGGER ${name}\\b[\\s\\S]*?END;`));
  if (!trigger) throw new Error('Missing trigger');
  db.exec(trigger[0]);
}

describe('experimental priced unbound recovery', () => {
  const contract = { compatibility, pricing: pricing.pricing };

  it('recovers priced startup without current credentials while retaining the cap', () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-priced-startup-recovery-'));
    const { db, approval, capability } = admittedForRecovery(join(directory, 'history.sqlite'));
    const registry = new LaunchRegistry();
    const warnings: unknown[] = [];
    try {
      const before = snapshot(db);
      const parent = claimStrictV2Parent(db, 'root');
      try {
        recoverStrictV2UnboundAdmissions(db, registry, (warning) => warnings.push(warning));
        expect(snapshot(db)).toEqual(before);
        expect(warnings).toHaveLength(1);
      } finally {
        parent.release();
      }
      warnings.length = 0;
      recoverStrictV2UnboundAdmissions(db, registry, (warning) => warnings.push(warning));
      expect(warnings).toEqual([]);
      expect(inspectStrictV2AtomicAcceptedReceipt(db, approval, contract)).toMatchObject({
        status: 'atomic_local_receipt',
      });
      expect(sumRunningCaps(db)).toBe(2);
      expect(
        db.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
      ).toBe('abandoned');
      const worker = claimStrictV2Execution(db, 'root');
      try {
        expect(() =>
          bindStrictV2Prespawn(
            db,
            { rootId: 'root', generation: 2, capability, processIdentity: 'late-child' },
            worker,
          ),
        ).toThrow();
      } finally {
        worker.release();
      }
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(['attempt', 'revision', 'journal', 'receipt', 'committed'])(
    'retains the reservation after priced recovery process death at %s',
    async (mode) => {
      const directory = mkdtempSync(join(tmpdir(), 'lc-priced-recovery-crash-'));
      const path = join(directory, 'history.sqlite');
      const { db, approval, capability } = admittedForRecovery(path);
      const before = snapshot(db);
      const receipt = inspectStrictV2AtomicAcceptedReceipt(db, approval, contract);
      const child = spawn(process.execPath, [viteNode, crashWorker, path, mode, 'priced'], {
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
            throw new Error(`Priced recovery barrier failed: ${stdout} ${stderr}`);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(stdout).toBe(`${mode}\n`);
        if (mode !== 'committed') {
          expect(() => recoverExperimentalPricedStrictV2UnboundAdmission(db, 'root')).toThrow();
          expect(snapshot(db)).toEqual(before);
        }
        expect(child.kill('SIGKILL')).toBe(true);
        expect(await exit).toEqual({ code: null, signal: 'SIGKILL' });
        if (mode !== 'committed') {
          expect(snapshot(db)).toEqual(before);
          expect(recoverExperimentalPricedStrictV2UnboundAdmission(db, 'root')).toBe(2);
        } else {
          expect(() => recoverExperimentalPricedStrictV2UnboundAdmission(db, 'root')).toThrow();
        }
        expect(inspectStrictV2AtomicAcceptedReceipt(db, approval, contract)).toEqual(receipt);
        expect(sumRunningCaps(db)).toBe(2);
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
        const worker = claimStrictV2Execution(db, 'root');
        try {
          expect(() =>
            bindStrictV2Prespawn(
              db,
              { rootId: 'root', generation: 2, capability, processIdentity: 'late-child' },
              worker,
            ),
          ).toThrow();
        } finally {
          worker.release();
        }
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

  it('requires opt-in and revokes the capability without releasing the reservation', () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-priced-recovery-'));
    const { db, approval, capability } = admittedForRecovery(join(directory, 'history.sqlite'));
    try {
      const before = snapshot(db);
      expect(() => recoverStrictV2UnboundAdmission(db, 'root')).toThrow();
      expect(snapshot(db)).toEqual(before);
      const receipt = inspectStrictV2AtomicAcceptedReceipt(db, approval, contract);
      expect(recoverExperimentalPricedStrictV2UnboundPrespawn(db, 'root', contract)).toBe(2);
      expect(inspectStrictV2AtomicAcceptedReceipt(db, approval, contract)).toEqual(receipt);
      expect(sumRunningCaps(db)).toBe(2);
      expect(
        db.prepare('SELECT state FROM strict_v2_attempts WHERE generation = 2').pluck().get(),
      ).toBe('abandoned');
      const worker = claimStrictV2Execution(db, 'root');
      try {
        expect(() =>
          bindStrictV2Prespawn(
            db,
            { rootId: 'root', generation: 2, capability, processIdentity: 'late-child' },
            worker,
          ),
        ).toThrow();
      } finally {
        worker.release();
      }
      expect(() =>
        recoverExperimentalPricedStrictV2UnboundPrespawn(db, 'root', contract),
      ).toThrow();
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    'parent',
    'worker',
    'unproven',
    'compatibility',
    'evidence',
    'receipt',
    'provenance',
  ] as const)('fails closed on %s without changing persisted evidence', (mode) => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-priced-recovery-invalid-'));
    const { db } = admittedForRecovery(join(directory, 'history.sqlite'), mode !== 'unproven');
    let held:
      | ReturnType<typeof claimStrictV2Parent>
      | ReturnType<typeof claimStrictV2Execution>
      | undefined;
    try {
      if (mode === 'parent') held = claimStrictV2Parent(db, 'root');
      if (mode === 'worker') held = claimStrictV2Execution(db, 'root');
      if (mode === 'evidence') {
        db.exec('DROP TRIGGER strict_v2_generation_pricing_evidence_no_update');
        db.exec(
          `UPDATE strict_v2_generation_pricing_evidence SET evidence_sha256 = '${'0'.repeat(64)}'`,
        );
        restoreTrigger(
          db,
          GENERATION_PRICING_EVIDENCE_SQL,
          'strict_v2_generation_pricing_evidence_no_update',
        );
      }
      if (mode === 'receipt') {
        db.exec('DROP TRIGGER strict_v2_accepted_provenance_no_update');
        db.exec(`UPDATE strict_v2_accepted_provenance SET receipt_sha256 = '${'0'.repeat(64)}'`);
        restoreTrigger(
          db,
          STRICT_V2_ACCEPTED_RECEIPT_SQL,
          'strict_v2_accepted_provenance_no_update',
        );
      }
      if (mode === 'provenance') {
        db.exec('DROP TRIGGER strict_v2_parent_provenance_no_update');
        db.exec("UPDATE strict_v2_parent_provenance SET request_id = 'other'");
        restoreTrigger(
          db,
          STRICT_V2_PARENT_PROVENANCE_SQL,
          'strict_v2_parent_provenance_no_update',
        );
      }
      const before = snapshot(db);
      const candidate =
        mode === 'compatibility'
          ? { ...contract, compatibility: { ...compatibility, credentialScope: 'other' } }
          : contract;
      expect(() =>
        recoverExperimentalPricedStrictV2UnboundPrespawn(db, 'root', candidate),
      ).toThrow();
      expect(snapshot(db)).toEqual(before);
      expect(sumRunningCaps(db)).toBe(2);
    } finally {
      held?.release();
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rolls back abandonment when post-write verification fails', () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-priced-recovery-rollback-'));
    const { db } = admittedForRecovery(join(directory, 'history.sqlite'));
    try {
      const before = snapshot(db);
      const rejecting = {
        ...contract,
        pricing: {
          ...contract.pricing,
          verify: (...args: Parameters<typeof contract.pricing.verify>) => {
            if (args[0].attempts.some((attempt) => attempt.state === 'abandoned'))
              throw new Error('Post-write verification failed');
            return contract.pricing.verify(...args);
          },
        },
      };
      expect(() => recoverExperimentalPricedStrictV2UnboundPrespawn(db, 'root', rejecting)).toThrow(
        'Post-write verification failed',
      );
      expect(snapshot(db)).toEqual(before);
      expect(sumRunningCaps(db)).toBe(2);
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

function subsequentFixture() {
  const { db, approval: firstApproval } = fixture();
  admitExperimentalPricedStrictV2Prespawn(
    db,
    firstApproval,
    inputs,
    pricing,
    readStrictV2AdmissionBudget,
  );
  abandonStrictV2Prespawn(db, 'root', 2);
  const pricedInputs = {
    ...inputs,
    validateGenerations: (history: Parameters<typeof validateStrictV2GenerationPolicy>[0]) => ({
      ok: true,
      spendUsd: history.root.spendUsd,
    }),
  };
  function approval() {
    const preview = previewStrictV2(
      db,
      'root',
      compatibility,
      pricedInputs.validate,
      readStrictV2AdmissionBudget,
      pricedInputs.generations,
      pricedInputs.validateGenerations,
      pricing.pricing,
    );
    expect(preview.replayValid).toBe(true);
    const snapshotRow = db
      .prepare('SELECT snapshot_bytes FROM strict_v2_roots WHERE root_id = ?')
      .get('root') as { snapshot_bytes: Buffer };
    const snapshotValue = JSON.parse(snapshotRow.snapshot_bytes.toString());
    const proposal = pricing.propose(snapshotValue.run, 'root', 3, preview.previewToken);
    if (!proposal.ok) throw new Error(proposal.reason);
    return {
      ...firstApproval,
      requestId: 'priced-request-3',
      previewToken: proposal.previewToken,
    };
  }
  return { db, firstApproval, pricedInputs, approval };
}

describe('experimental priced pre-spawn admission', () => {
  it('atomically binds pricing, verifies receipts, and preserves exact retries and conflicts', () => {
    const { db, approval, proposal } = fixture();
    try {
      const result = admitExperimentalPricedStrictV2Prespawn(
        db,
        approval,
        inputs,
        pricing,
        readStrictV2AdmissionBudget,
      );
      expect(result).toMatchObject({
        replayed: false,
        receipt: { decision: 'accepted', generation: 2 },
      });
      expect(result).toHaveProperty('capability');
      expect(findGenerationPricingEvidence(db, 'root', 2)?.evidence).toEqual(
        strictV2Decode(proposal.evidence),
      );
      const row = db
        .prepare(
          "SELECT arguments_bytes FROM strict_v2_journal WHERE operation_type = 'resume_admitted'",
        )
        .get() as { arguments_bytes: Buffer };
      expect(JSON.parse(row.arguments_bytes.toString()).arguments.generationPricingSha256).toBe(
        proposal.evidence.sha256,
      );
      const contract = { compatibility, pricing: pricing.pricing };
      expect(inspectStrictV2AtomicAcceptedReceipt(db, approval, contract)).toMatchObject({
        status: 'atomic_local_receipt',
        admissionAllowed: false,
      });
      expect(() => inspectStrictV2AtomicAcceptedReceipt(db, approval)).toThrow();
      const before = snapshot(db);
      expect(
        admitExperimentalPricedStrictV2Prespawn(
          db,
          approval,
          inputs,
          {
            ...pricing,
            propose: () => {
              throw new Error('retry recalculated');
            },
          },
          readStrictV2AdmissionBudget,
        ),
      ).toEqual({ replayed: true, receipt: result.receipt });
      expect(() =>
        admitExperimentalPricedStrictV2Prespawn(
          db,
          { ...approval, approvedCapUsd: 1 },
          inputs,
          pricing,
          readStrictV2AdmissionBudget,
        ),
      ).toThrow(/conflict/);
      expect(() =>
        admitStrictV2Prespawn(db, approval, inputs, readStrictV2AdmissionBudget),
      ).toThrow();
      expect(snapshot(db)).toEqual(before);
    } finally {
      db.close();
    }
  });

  it('refuses stale approval and rolls back failed verification', () => {
    const { db, approval } = fixture();
    try {
      const before = snapshot(db);
      const rejecting = {
        ...pricing,
        pricing: { ...pricing.pricing, validateEvidence: () => false },
      };
      expect(() =>
        admitExperimentalPricedStrictV2Prespawn(
          db,
          approval,
          inputs,
          rejecting,
          readStrictV2AdmissionBudget,
        ),
      ).toThrow();
      expect(snapshot(db)).toEqual(before);
      const result = admitExperimentalPricedStrictV2Prespawn(
        db,
        { ...approval, previewToken: '0'.repeat(64) },
        inputs,
        pricing,
        readStrictV2AdmissionBudget,
      );
      expect(result.receipt).toMatchObject({ decision: 'rejected', code: 'stale_preview' });
      expect(findGenerationPricingEvidence(db, 'root', 2)).toBeUndefined();
      expect(
        admitExperimentalPricedStrictV2Prespawn(
          db,
          { ...approval, previewToken: '0'.repeat(64) },
          inputs,
          pricing,
          readStrictV2AdmissionBudget,
        ),
      ).toEqual({ replayed: true, receipt: result.receipt });
    } finally {
      db.close();
    }
  });

  it('fails closed on malformed proposals and proposal writes', () => {
    const { db, approval } = fixture();
    try {
      const before = snapshot(db);
      expect(() =>
        admitExperimentalPricedStrictV2Prespawn(
          db,
          approval,
          inputs,
          {
            ...pricing,
            propose: () => ({
              ok: true,
              evidence: { json: '{}', sha256: '0'.repeat(64) },
              previewToken: approval.previewToken,
            }),
          },
          readStrictV2AdmissionBudget,
        ),
      ).toThrow();
      expect(() =>
        admitExperimentalPricedStrictV2Prespawn(
          db,
          approval,
          inputs,
          {
            ...pricing,
            propose: () => {
              db.prepare("UPDATE runs SET heartbeat_at = 'changed' WHERE id = 'root'").run();
              return { ok: false, reason: 'changed' };
            },
          },
          readStrictV2AdmissionBudget,
        ),
      ).toThrow(/changed the database/);
      expect(snapshot(db)).toEqual(before);
    } finally {
      db.close();
    }
  });

  it.each([
    ['strict_v2_journal', "NEW.operation_type = 'resume_admitted'"],
    ['strict_v2_accepted_provenance', '1'],
  ])('rolls back pricing and reservation when %s insertion fails', (table, condition) => {
    const { db, approval } = fixture();
    try {
      const before = snapshot(db);
      db.exec(`CREATE TRIGGER priced_admission_abort AFTER INSERT ON ${table}
        WHEN ${condition} BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
      expect(() =>
        admitExperimentalPricedStrictV2Prespawn(
          db,
          approval,
          inputs,
          pricing,
          readStrictV2AdmissionBudget,
        ),
      ).toThrow(/injected failure/);
      expect(snapshot(db)).toEqual(before);
    } finally {
      db.close();
    }
  });

  it('rejects a proposal whose token does not bind its evidence', () => {
    const { db, approval, proposal } = fixture();
    try {
      const before = snapshot(db);
      expect(() =>
        admitExperimentalPricedStrictV2Prespawn(
          db,
          approval,
          inputs,
          {
            ...pricing,
            propose: () => ({ ...proposal, previewToken: '0'.repeat(64) }),
          },
          readStrictV2AdmissionBudget,
        ),
      ).toThrow(/Invalid generation pricing proposal/);
      expect(snapshot(db)).toEqual(before);
    } finally {
      db.close();
    }
  });

  it('admits a subsequent priced generation, retaining the reservation and reconciling retries', () => {
    const { db, firstApproval, pricedInputs, approval } = subsequentFixture();
    try {
      const terms = approval();
      const legacy = admitStrictV2Prespawn(db, terms, pricedInputs, readStrictV2AdmissionBudget);
      expect(legacy.receipt).toMatchObject({ decision: 'rejected', code: 'stale_preview' });
      const optedInTerms = approval();
      const result = admitExperimentalPricedStrictV2Prespawn(
        db,
        { ...optedInTerms, requestId: 'priced-request-3-opt-in' },
        pricedInputs,
        pricing,
        readStrictV2AdmissionBudget,
      );
      expect(result.receipt).toMatchObject({ decision: 'accepted', generation: 3 });
      expect(result).toHaveProperty('capability');
      expect(findGenerationPricingEvidence(db, 'root', 3)?.evidence).toMatchObject({
        rootId: 'root',
        generation: 3,
      });
      expect(db.prepare("SELECT status, cost_cap_usd FROM runs WHERE id = 'root'").get()).toEqual({
        status: 'running',
        cost_cap_usd: 2,
      });
      expect(db.prepare('SELECT COUNT(*) AS count FROM strict_v2_attempts').get()).toEqual({
        count: 3,
      });
      const contract = { compatibility, pricing: pricing.pricing };
      expect(inspectStrictV2AtomicAcceptedReceipt(db, firstApproval, contract)).toMatchObject({
        status: 'atomic_local_receipt',
      });
      expect(
        inspectStrictV2AtomicAcceptedReceipt(db, result.receipt.approval, contract),
      ).toMatchObject({ status: 'atomic_local_receipt' });
      expect(
        admitExperimentalPricedStrictV2Prespawn(
          db,
          result.receipt.approval,
          pricedInputs,
          {
            ...pricing,
            propose: () => {
              throw new Error('retry recalculated');
            },
          },
          readStrictV2AdmissionBudget,
        ),
      ).toEqual({ replayed: true, receipt: result.receipt });
      expect(() =>
        admitExperimentalPricedStrictV2Prespawn(
          db,
          { ...result.receipt.approval, approvedCapUsd: 1 },
          pricedInputs,
          pricing,
          readStrictV2AdmissionBudget,
        ),
      ).toThrow(/conflict/);
      expect(snapshot(db).strict_v2_generation_pricing_evidence).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it('admits a subsequent priced generation after a settled priced dispatch with the real policy', () => {
    vi.useFakeTimers();
    const priorDate = new Date(`${date}T00:00:00.000Z`);
    priorDate.setUTCDate(priorDate.getUTCDate() - 2);
    const priorDateIso = priorDate.toISOString().slice(0, 10);
    vi.setSystemTime(new Date(`${priorDateIso}T12:00:00.000Z`));
    const directory = mkdtempSync(join(tmpdir(), 'strict-v2-priced-admission-'));
    let db: ReturnType<typeof strictV2InitialFixture>['db'] | undefined;
    let claim: ReturnType<typeof claimStrictV2Execution> | undefined;
    try {
      const fixture = strictV2InitialFixture(join(directory, 'council.db'));
      db = fixture.db;
      const { input } = fixture;
      const previous = createGenerationPricingEvidence(
        { rootId: 'root', generation: 1 },
        {
          provider: 'openai',
          model: 'gpt-6-astra',
          validFrom: priorDateIso,
          validThrough: priorDateIso,
          maxInputTokens: 300_000,
          maxOutputTokens: 10_000,
          cacheMode: 'included-in-input-no-storage',
        },
      );
      if (!previous.ok || previous.value.kind !== 'catalog-bound')
        throw new Error('Missing snapshot pricing');
      const snapshotPolicy = previous.value.policy;
      const frozen = {
        version: 'token-v1' as const,
        inputUsdPerMillion: snapshotPolicy.inputUsdPerMillion,
        outputUsdPerMillion: snapshotPolicy.outputUsdPerMillion,
        policy: JSON.parse(strictV2Encode(snapshotPolicy).json),
      };
      input.snapshot.pricing = frozen;
      input.snapshot.run.pricing = frozen;
      input.snapshot.run.root.started_at = `${priorDateIso}T00:00:00.000Z`;
      input.snapshot.run.root.cost_cap_usd = 20;
      input.snapshot.run.children[0].cost_cap_usd = 20;
      input.snapshot.run.provider.model = snapshotPolicy.model;
      input.snapshot.run.provider.maxTokens = snapshotPolicy.maxOutputTokens;
      input.snapshot.run.procedure.phases[0].turns.push({
        actor: 'a',
        act: 'second',
        when: 'true',
      });
      db.prepare("UPDATE runs SET cost_cap_usd = 20 WHERE id IN ('root', 'child')").run();
      publishAcceptedActorHistory(db, input);

      vi.setSystemTime(new Date(`${date}T12:00:00.000Z`));
      const initialPreview = previewStrictV2(
        db,
        'root',
        compatibility,
        inputs.validate,
        readStrictV2AdmissionBudget,
        inputs.generations,
        inputs.validateGenerations,
      );
      expect(initialPreview.replayValid).toBe(true);
      const firstProposal = pricing.propose(
        input.snapshot.run,
        'root',
        2,
        initialPreview.previewToken,
      );
      if (!firstProposal.ok) throw new Error(firstProposal.reason);
      const firstApproval = {
        version: 2 as const,
        rootId: 'root',
        requestId: 'real-priced-dispatch-2',
        previewToken: firstProposal.previewToken,
        approvedCapUsd: 20,
        confirmCost: true as const,
        acknowledgeUncertainCharges: true as const,
      };
      const first = admitExperimentalPricedStrictV2Prespawn(
        db,
        firstApproval,
        inputs,
        pricing,
        readStrictV2AdmissionBudget,
      );
      expect(first.receipt).toMatchObject({ decision: 'accepted', generation: 2 });
      if (first.replayed || !first.capability) throw new Error('Missing spawn capability');
      claim = claimStrictV2Execution(db, 'root');
      const processIdentity = 'priced-worker-2';
      const { handshakeNonceId } = bindStrictV2Prespawn(
        db,
        { rootId: 'root', generation: 2, capability: first.capability, processIdentity },
        claim,
      );
      const owner = { pid: process.pid, processIdentity, handshakeId: handshakeNonceId };
      const writes = strictV2WorkerWrites({
        db,
        generation: 2,
        processIdentity,
        handshakeNonceId,
        settlementPricing: { compatibility, contract: pricing.pricing },
      });
      const row = db.prepare('SELECT checkpoint_bytes FROM strict_v2_checkpoints').get() as {
        checkpoint_bytes: Buffer;
      };
      const checkpoint = JSON.parse(row.checkpoint_bytes.toString()) as ChildCheckpoint;
      const machine = toMachine(input.snapshot.run, checkpoint);
      const turn = advanceTurn(machine);
      if (!turn) throw new Error('Missing second turn');
      const write = (expectedRevision: number) => ({
        lease: { rootId: 'root', epoch: 2 },
        childId: 'child',
        expectedRevision,
      });
      const created = createGenerationPricingEvidence(
        { rootId: 'root', generation: 2 },
        {
          provider: 'openai',
          model: 'gpt-6-astra',
          validFrom: date,
          validThrough: date,
          maxInputTokens: 300_000,
          maxOutputTokens: 10_000,
          cacheMode: 'included-in-input-no-storage',
        },
      );
      if (!created.ok || created.value.kind !== 'catalog-bound')
        throw new Error('Missing generation pricing');
      expect(findGenerationPricingEvidence(db, 'root', 2)?.evidence).toEqual(created.value);
      const policy = created.value.policy;
      const maximum = estimateHistoricalStrictV2Pricing(policy, {
        inputTokens: policy.maxInputTokens,
        outputTokens: policy.maxOutputTokens,
        date,
      });
      const observed = estimateHistoricalStrictV2Pricing(policy, {
        inputTokens: 2,
        outputTokens: 1,
        date,
      });
      if (!maximum.ok || !observed.ok) throw new Error('Missing estimate');
      writes.openTurn(
        owner,
        write(checkpoint.revision),
        save(machine, checkpoint.machine.turnsTaken + 1),
        openStrictTurn(turn, () => 2),
      );
      expect(
        writes.dispatchActor(owner, write(checkpoint.revision + 1), 0, 'call-2', {
          version: 'strict-dispatch-bound-v2',
          bodySha256: 'a'.repeat(64),
          requestBytes: 100,
          costUpperBoundUsd: maximum.value.costUsd,
          pricingDate: date,
        }).kind,
      ).toBe('created');
      writes.actorSucceeded(
        owner,
        write(checkpoint.revision + 2),
        0,
        'call-2',
        { content: 'second answer', actType: 'written', isAiGenerated: true },
        {
          id: 'call-2',
          runId: 'child',
          provider: 'openai',
          model: policy.model,
          inputTokens: 2,
          outputTokens: 1,
          costUsd: observed.value.costUsd,
        },
        true,
      );
      completeTurn(
        machine,
        turn.phase.id,
        turnKey(turn.turn.act, turn.roundIndex ?? undefined),
        'second answer',
      );
      writes.checkpointTurn(
        owner,
        write(checkpoint.revision + 3),
        save(machine, checkpoint.machine.turnsTaken + 1),
      );
      publishStrictV2Drain(db, {
        rootId: 'root',
        generation: 2,
        workerPid: process.pid,
        processIdentity,
        handshakeNonceId,
        transportDrained: true,
      });
      const activeDb = db;
      strictV2Write(activeDb, () => {
        appendStrictV2SettlementInterruption(
          activeDb,
          {
            rootId: 'root',
            generation: 2,
            workerPid: process.pid,
            processIdentity,
            handshakeNonceId,
          },
          new Date().toISOString(),
        );
        activeDb.prepare("UPDATE runs SET status = 'errored' WHERE id = 'root'").run();
      });
      claim.release();
      claim = undefined;

      const adapted = adaptExperimentalPersistedGenerationPricing(db, 'root', compatibility);
      expect(adapted.state.calls.map(({ generation, state }) => [generation, state])).toEqual([
        [1, 'committed'],
        [2, 'committed'],
      ]);
      expect(adapted.history.costs).toContainEqual(
        expect.objectContaining({ id: 'call-2', costUsd: observed.value.costUsd }),
      );
      expect(adapted.state.status).toBe('errored');
      expect(adapted.state.attempts.at(-1)?.state).toBe('drained');
      expect(
        validateStrictV2GenerationPolicy(adapted.history, compatibility, { mode: 'preview' }),
      ).toEqual({ ok: false });
      expect(
        pricing.pricing.validate(adapted.history, compatibility, { mode: 'preview' }, adapted),
      ).toEqual({ ok: true, spendUsd: adapted.history.root.spendUsd });
      const preview = previewStrictV2(
        db,
        'root',
        compatibility,
        inputs.validate,
        readStrictV2AdmissionBudget,
        inputs.generations,
        inputs.validateGenerations,
        pricing.pricing,
      );
      expect(preview.replayValid).toBe(true);
      const proposal = pricing.propose(input.snapshot.run, 'root', 3, preview.previewToken);
      if (!proposal.ok) throw new Error(proposal.reason);
      const result = admitExperimentalPricedStrictV2Prespawn(
        db,
        {
          ...firstApproval,
          requestId: 'real-priced-dispatch-3',
          previewToken: proposal.previewToken,
        },
        inputs,
        pricing,
        readStrictV2AdmissionBudget,
      );
      expect(result.receipt).toMatchObject({ decision: 'accepted', generation: 3 });
      expect(result).toHaveProperty('capability');
      expect(findGenerationPricingEvidence(db, 'root', 3)?.evidence).toEqual(
        strictV2Decode(proposal.evidence),
      );
    } finally {
      claim?.release();
      db?.close();
      rmSync(directory, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it('rejects the exact legacy preview token after priced admission without downgrading', () => {
    const { db, firstApproval, pricedInputs } = subsequentFixture();
    try {
      const legacyPreview = previewStrictV2(
        db,
        'root',
        compatibility,
        inputs.validate,
        readStrictV2AdmissionBudget,
        inputs.generations,
        inputs.validateGenerations,
      );
      expect(legacyPreview.replayValid).toBe(false);
      const terms = {
        ...firstApproval,
        requestId: 'legacy-exact-token',
        previewToken: legacyPreview.previewToken,
      };
      const before = snapshot(db);
      const result = admitStrictV2Prespawn(db, terms, pricedInputs, readStrictV2AdmissionBudget);
      expect(result.receipt).toMatchObject({ decision: 'rejected', code: 'invalid_eligibility' });
      expect(result).not.toHaveProperty('capability');
      const after = snapshot(db);
      for (const table of [
        'runs',
        'strict_v2_roots',
        'strict_v2_attempts',
        'strict_v2_spawn_capabilities',
        'strict_v2_journal',
        'strict_v2_operation_receipts',
        'strict_v2_accepted_provenance',
        'strict_v2_generation_pricing_evidence',
      ]) {
        expect(after[table]).toEqual(before[table]);
      }
      expect(findGenerationPricingEvidence(db, 'root', 3)).toBeUndefined();
      expect(admitStrictV2Prespawn(db, terms, pricedInputs, readStrictV2AdmissionBudget)).toEqual({
        replayed: true,
        receipt: result.receipt,
      });
    } finally {
      db.close();
    }
  });

  it('refuses stale and invalid priced histories without creating another generation', () => {
    const { db, pricedInputs, approval } = subsequentFixture();
    try {
      const terms = approval();
      const stale = admitExperimentalPricedStrictV2Prespawn(
        db,
        { ...terms, previewToken: '0'.repeat(64) },
        pricedInputs,
        pricing,
        readStrictV2AdmissionBudget,
      );
      expect(stale.receipt).toMatchObject({ decision: 'rejected', code: 'stale_preview' });
      const invalid = admitExperimentalPricedStrictV2Prespawn(
        db,
        { ...terms, requestId: 'invalid-pricing' },
        pricedInputs,
        { ...pricing, pricing: { ...pricing.pricing, validateEvidence: () => false } },
        readStrictV2AdmissionBudget,
      );
      expect(invalid.receipt).toMatchObject({
        decision: 'rejected',
        code: 'invalid_eligibility',
      });
      expect(findGenerationPricingEvidence(db, 'root', 3)).toBeUndefined();
      expect(db.prepare('SELECT COUNT(*) AS count FROM strict_v2_attempts').get()).toEqual({
        count: 2,
      });
    } finally {
      db.close();
    }
  });

  it('rejects an insufficient retained budget and rolls back failed priced verification', () => {
    const { db, pricedInputs, approval } = subsequentFixture();
    try {
      const terms = approval();
      const before = snapshot(db);
      expect(() =>
        admitExperimentalPricedStrictV2Prespawn(
          db,
          terms,
          pricedInputs,
          {
            ...pricing,
            pricing: {
              ...pricing.pricing,
              validateEvidence: (evidence, identity) =>
                identity.generation === 2 && pricing.pricing.validateEvidence(evidence, identity),
            },
          },
          readStrictV2AdmissionBudget,
        ),
      ).toThrow();
      expect(snapshot(db)).toEqual(before);
      setAppState(db, 'config.global_budget_usd', '1');
      const budgetTerms = approval();
      const result = admitExperimentalPricedStrictV2Prespawn(
        db,
        budgetTerms,
        pricedInputs,
        pricing,
        readStrictV2AdmissionBudget,
      );
      expect(result.receipt).toMatchObject({ decision: 'rejected', code: 'budget_exceeded' });
      expect(findGenerationPricingEvidence(db, 'root', 3)).toBeUndefined();
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").get()).toEqual({
        status: 'running',
      });
    } finally {
      db.close();
    }
  });
});
