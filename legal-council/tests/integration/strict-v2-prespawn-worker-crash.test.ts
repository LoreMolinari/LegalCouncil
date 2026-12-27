import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import {
  observeStrictV2DeadOwner,
  recoverStrictV2DeadOwner,
} from '../../src/db/strict-v2-dead-owner-recovery.js';
import { readStrictV2DeadOwnerUncertainty } from '../../src/db/strict-v2-dead-owner-uncertainty.js';
import { admitStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-admission.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { previewResume } from '../../src/services/run-resume.js';
import { superviseStrictV2PrespawnControl } from '../../src/services/strict-v2-prespawn-supervisor.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from '../db/strict-v2-accepted-fixture.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const workerPath = fileURLToPath(
  new URL('./strict-v2-prespawn-worker-crash-process.ts', import.meta.url),
);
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

async function waitForMarker(path: string, mode: string, exited: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const marker = new Promise<void>((resolve, reject) => {
    const deadline = Date.now() + 15000;
    const check = () => {
      if (existsSync(path) && readFileSync(path, 'utf8') === `${mode}\n`) return resolve();
      if (Date.now() >= deadline) return reject(new Error(`Crash point timed out: ${mode}`));
      timer = setTimeout(check, 20);
    };
    check();
  });
  try {
    await Promise.race([
      marker,
      exited.then((result) => {
        throw new Error(`Worker exited before crash point: ${JSON.stringify(result)}`);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

describe('pre-spawn generation-two worker crash boundaries', () => {
  const modes = ['dispatch', 'success', 'failure', 'checkpoint', 'finish'].flatMap((operation) =>
    ['inside', 'after'].map((timing) => `${timing}:${operation}`),
  );
  it.each(modes)(
    'preserves atomic history and reservation at %s',
    async (mode) => {
      const directory = mkdtempSync(join(tmpdir(), 'lc-prespawn-worker-crash-'));
      const path = join(directory, 'history.sqlite');
      const marker = join(directory, 'marker');
      const { db, input } = strictV2InitialFixture(path);
      let control: ReturnType<typeof superviseStrictV2PrespawnControl> | undefined;
      try {
        input.snapshot.run.procedure.phases[0].turns.push({
          actor: 'a',
          act: 'reply',
          when: 'true',
        });
        const machine = createMachineState(
          input.snapshot.run.procedure,
          input.snapshot.run.root.profile,
          [],
        );
        machine.status = 'running';
        input.checkpoints[0].machine = save(machine, 0);
        publishAcceptedActorHistory(db, input);
        const preview = previewStrictV2(
          db,
          'root',
          inputs.compatibility,
          inputs.validate,
          readStrictV2AdmissionBudget,
          inputs.generations,
          inputs.validateGenerations,
        );
        const approval = {
          version: 2 as const,
          rootId: 'root',
          requestId: 'crash-request',
          previewToken: preview.previewToken,
          approvedCapUsd: 2,
          confirmCost: true as const,
          acknowledgeUncertainCharges: true as const,
        };
        const admission = admitStrictV2Prespawn(db, approval, inputs, readStrictV2AdmissionBudget);
        if (admission.replayed || !admission.capability) throw new Error('Admission failed');
        control = superviseStrictV2PrespawnControl(
          db,
          { rootId: 'root', generation: 2 },
          admission.capability,
          process.execPath,
          [viteNode, workerPath, mode, marker],
          10000,
        );
        const evidence = await control.ready;
        await waitForMarker(marker, mode, control.exited);
        control.stop();
        expect(await control.exited).toEqual({ code: null, signal: 'SIGKILL' });

        const [timing, operation] = mode.split(':');
        const dispatched = operation !== 'dispatch' || timing === 'after';
        const succeeded =
          ['checkpoint', 'finish'].includes(operation) ||
          (operation === 'success' && timing === 'after');
        const failed = operation === 'failure' && timing === 'after';
        const checkpointed =
          operation === 'finish' || (operation === 'checkpoint' && timing === 'after');
        const finished = operation === 'finish' && timing === 'after';
        expect(
          db.prepare('SELECT generation, phase FROM strict_v2_call_receipts ORDER BY rowid').all(),
        ).toEqual([
          { generation: 1, phase: 'dispatch' },
          { generation: 1, phase: 'success' },
          ...(dispatched ? [{ generation: 2, phase: 'dispatch' }] : []),
          ...(succeeded ? [{ generation: 2, phase: 'success' }] : []),
          ...(failed ? [{ generation: 2, phase: 'failure' }] : []),
        ]);
        expect(db.prepare('SELECT content FROM transcripts ORDER BY rowid').pluck().all()).toEqual([
          'answer',
          ...(succeeded ? ['second answer'] : []),
        ]);
        expect(db.prepare('SELECT COUNT(*) FROM cost_events').pluck().get()).toBe(
          1 + Number(succeeded) + Number(failed),
        );
        expect(db.prepare('SELECT cost_usd FROM cost_events ORDER BY rowid').pluck().all()).toEqual(
          [0.000001, ...(succeeded || failed ? [0.000001] : [])],
        );
        expect(
          db
            .prepare(
              "SELECT operation_type FROM strict_v2_journal WHERE generation = 2 AND operation_type IN ('checkpoint', 'finish') ORDER BY rowid",
            )
            .pluck()
            .all(),
        ).toEqual([...(checkpointed ? ['checkpoint'] : []), ...(finished ? ['finish'] : [])]);
        expect(db.prepare('SELECT COUNT(*) FROM run_outcomes').pluck().get()).toBe(
          Number(finished),
        );
        expect(sumRunningCaps(db)).toBe(2);
        expect(db.prepare('SELECT COUNT(*) FROM strict_v2_final_settlements').pluck().get()).toBe(
          0,
        );
        expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(db.pragma('foreign_key_check')).toEqual([]);

        const observed = observeStrictV2DeadOwner(db, 'root');
        expect(observed).toMatchObject({ generation: 2, workerPid: evidence.pid });
        expect(recoverStrictV2DeadOwner(db, observed!)).toBe(true);
        expect(recoverStrictV2DeadOwner(db, observed!)).toBe(false);
        const uncertainty = readStrictV2DeadOwnerUncertainty(db, 'root');
        if (dispatched && !succeeded) {
          expect(uncertainty).toEqual([
            {
              childId: 'child',
              turnOrdinal: 2,
              actorIndex: 0,
              callId: expect.any(String),
              source: failed ? 'failure' : 'dispatch',
            },
          ]);
          const unsafe = previewStrictV2(
            db,
            'root',
            inputs.compatibility,
            inputs.validate,
            readStrictV2AdmissionBudget,
            inputs.generations,
            inputs.validateGenerations,
          );
          expect(unsafe).toMatchObject({ replayValid: false, admissionAllowed: false });
          expect(
            admitStrictV2Prespawn(
              db,
              { ...approval, requestId: 'new-request', previewToken: unsafe.previewToken },
              inputs,
              readStrictV2AdmissionBudget,
            ),
          ).toMatchObject({
            replayed: false,
            receipt: { decision: 'rejected', generation: null },
          });
        } else expect(uncertainty).toHaveLength(0);
        const fenced = strictV2WorkerWrites({
          db,
          generation: 2,
          processIdentity: evidence.processIdentity,
          handshakeNonceId: observed!.handshakeNonceId,
        });
        expect(() =>
          fenced.verifyLease(
            {
              pid: evidence.pid,
              processIdentity: evidence.processIdentity,
              handshakeId: observed!.handshakeNonceId,
            },
            { rootId: 'root', epoch: 2 },
          ),
        ).toThrow();
        expect(admitStrictV2Prespawn(db, approval, inputs, readStrictV2AdmissionBudget)).toEqual({
          replayed: true,
          receipt: admission.receipt,
        });
        expect(db.prepare('SELECT COUNT(*) FROM strict_v2_attempts').pluck().get()).toBe(2);
        expect(sumRunningCaps(db)).toBe(2);
        expect(previewResume(db, 'root').eligible).toBe(false);
      } finally {
        control?.stop();
        if (control) await control.exited.catch(() => undefined);
        db.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    30000,
  );
});
