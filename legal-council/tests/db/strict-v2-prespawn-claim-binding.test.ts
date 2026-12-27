import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { claimStrictV2Execution } from '../../src/db/strict-v2-execution-claim.js';
import { admitStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-admission.js';
import { bindStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-binding.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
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

describe('pre-spawn execution claim binding', () => {
  it('rejects a genuine claim on another connection, including a symlink alias', () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-prespawn-claim-binding-'));
    const path = join(directory, 'history.sqlite');
    const alias = join(directory, 'alias.sqlite');
    const fixture = strictV2InitialFixture(path);
    const db = fixture.db;
    let other: Database.Database | undefined;
    try {
      publishAcceptedActorHistory(db, fixture.input);
      const preview = previewStrictV2(
        db,
        'root',
        inputs.compatibility,
        inputs.validate,
        readStrictV2AdmissionBudget,
        inputs.generations,
        inputs.validateGenerations,
      );
      const result = admitStrictV2Prespawn(
        db,
        {
          version: 2,
          rootId: 'root',
          requestId: 'request',
          previewToken: preview.previewToken,
          approvedCapUsd: 2,
          confirmCost: true,
          acknowledgeUncertainCharges: true,
        },
        inputs,
        readStrictV2AdmissionBudget,
      );
      if (result.replayed || !result.capability) throw new Error('Missing capability');
      const binding = {
        rootId: 'root',
        generation: 2,
        capability: result.capability,
        processIdentity: 'child',
      };
      symlinkSync(path, alias);
      other = new Database(alias);
      prepareStrictV2Writer(other);
      const claim = claimStrictV2Execution(db, 'root');
      try {
        const before = {
          attempt: db.prepare('SELECT * FROM strict_v2_attempts WHERE generation = 2').get(),
          run: db.prepare("SELECT * FROM runs WHERE id = 'root'").get(),
          journal: db.prepare('SELECT * FROM strict_v2_journal ORDER BY rowid').all(),
          bindings: db.prepare('SELECT * FROM strict_v2_spawn_capability_bindings').all(),
        };
        expect(() => bindStrictV2Prespawn(other!, binding, claim)).toThrow(/claim does not match/);
        expect(db.prepare('SELECT * FROM strict_v2_attempts WHERE generation = 2').get()).toEqual(
          before.attempt,
        );
        expect(db.prepare("SELECT * FROM runs WHERE id = 'root'").get()).toEqual(before.run);
        expect(db.prepare('SELECT * FROM strict_v2_journal ORDER BY rowid').all()).toEqual(
          before.journal,
        );
        expect(db.prepare('SELECT * FROM strict_v2_spawn_capability_bindings').all()).toEqual(
          before.bindings,
        );
        expect(bindStrictV2Prespawn(db, binding, claim).handshakeNonceId).toBeTruthy();
        expect(() => bindStrictV2Prespawn(db, binding, claim)).toThrow(/unbound/);
      } finally {
        claim.release();
      }
    } finally {
      other?.close();
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
