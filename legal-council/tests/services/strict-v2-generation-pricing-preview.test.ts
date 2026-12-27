import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { recordGenerationPricingEvidence } from '../../src/db/generation-pricing-evidence.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { publishStrictV2Drain } from '../../src/db/strict-v2-drain.js';
import { proposeGenerationPricing } from '../../src/engine/generation-pricing-proposal.js';
import { freezeStrictV2Pricing } from '../../src/engine/strict-v2-pricing.js';
import { computeResumePreview } from '../../src/services/resume-service.js';
import {
  prepareStrictV2GenerationPricingPreview,
  prepareStrictV2ResumePreview,
} from '../../src/services/strict-v2-resume-preview.js';
import { strictV2Decode } from '../../src/types/strict-v2-canonical.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const date = '2026-11-15';
const compatibility = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};

function fixture(path = ':memory:') {
  const result = strictV2InitialFixture(path);
  const { input, db } = result;
  const policy = freezeStrictV2Pricing({
    provider: 'openai',
    model: 'gpt-6-astra',
    validFrom: date,
    validThrough: date,
    maxInputTokens: 300_000,
    maxOutputTokens: 10_000,
    cacheMode: 'included-in-input-no-storage',
  });
  if (!policy.ok) throw new Error(policy.reason);
  const pricing = {
    version: 'token-v1' as const,
    inputUsdPerMillion: policy.value.inputUsdPerMillion,
    outputUsdPerMillion: policy.value.outputUsdPerMillion,
    policy: { ...policy.value, sourceUrls: [...policy.value.sourceUrls] },
  };
  input.snapshot.pricing = pricing;
  input.snapshot.run.pricing = pricing;
  input.snapshot.run.root.started_at = `${date}T00:00:00Z`;
  input.snapshot.run.children[0].started_at = `${date}T00:00:00Z`;
  Object.assign(input.snapshot.run.provider, { model: 'gpt-6-astra', maxTokens: 10_000 });
  strictV2Write(db, () => createStrictV2InitialHistory(db, input));
  return result;
}

function drain(db: Database.Database) {
  publishStrictV2Drain(db, {
    rootId: 'root',
    generation: 1,
    workerPid: process.pid,
    processIdentity: 'test-process',
    handshakeNonceId: 'nonce',
    transportDrained: true,
  });
}

describe('internal generation pricing preview', () => {
  it('binds the validated stored snapshot and next generation without writes', () => {
    const { db, input } = fixture();
    try {
      drain(db);
      const before = db.prepare('SELECT total_changes()').pluck().get();
      const result = prepareStrictV2GenerationPricingPreview(db, 'root', compatibility, date);
      expect(result.preview).toMatchObject({
        eligible: false,
        admissionAllowed: false,
        replayValid: true,
        cleanBoundary: true,
      });
      expect(result.pricing).toEqual(
        proposeGenerationPricing(input.snapshot.run, 'root', 2, result.preview.previewToken, date),
      );
      if (!result.pricing) throw new Error('Missing pricing proposal');
      expect(strictV2Decode(result.pricing.evidence)).toMatchObject({
        rootId: 'root',
        generation: 2,
        policy: { provider: 'openai', model: 'gpt-6-astra', validFrom: date, validThrough: date },
      });
      expect(prepareStrictV2GenerationPricingPreview(db, 'root', compatibility, date)).toEqual(
        result,
      );
      const tomorrow = prepareStrictV2GenerationPricingPreview(
        db,
        'root',
        compatibility,
        '2026-11-16',
      );
      expect(tomorrow.pricing?.previewToken).not.toBe(result.pricing.previewToken);
      setAppState(db, 'config.global_budget_usd', '40');
      const changed = prepareStrictV2GenerationPricingPreview(db, 'root', compatibility, date);
      expect(changed.preview.previewToken).not.toBe(result.preview.previewToken);
      expect(changed.pricing?.previewToken).not.toBe(result.pricing.previewToken);
      expect(computeResumePreview(db, 'root')).toMatchObject({
        eligible: false,
        previewToken: null,
      });
      expect(db.prepare('SELECT total_changes()').pluck().get()).toBe(Number(before) + 1);
    } finally {
      db.close();
    }
  });

  it('refuses proposals for unsafe replay, unsupported pricing, and unexpected evidence', () => {
    const { db } = fixture();
    try {
      expect(
        prepareStrictV2GenerationPricingPreview(db, 'root', compatibility, date).pricing,
      ).toBeNull();
      drain(db);
      expect(
        prepareStrictV2GenerationPricingPreview(
          db,
          'root',
          {
            ...compatibility,
            credentialScope: 'other',
          },
          date,
        ).pricing,
      ).toBeNull();
      expect(
        prepareStrictV2GenerationPricingPreview(db, 'root', compatibility, '2026-02-30').pricing,
      ).toBeNull();
      expect(
        prepareStrictV2GenerationPricingPreview(db, 'missing', compatibility, date).pricing,
      ).toBeNull();
      strictV2Write(db, () =>
        recordGenerationPricingEvidence(db, {
          rootId: 'root',
          generation: 1,
          evidence: { unexpected: true },
        }),
      );
      const result = prepareStrictV2GenerationPricingPreview(db, 'root', compatibility, date);
      expect(result.preview.replayValid).toBe(false);
      expect(result.pricing).toBeNull();
    } finally {
      db.close();
    }
  });

  it('keeps preview and proposal on one SQLite snapshot during a concurrent change', () => {
    const directory = mkdtempSync(join(tmpdir(), 'strict-pricing-preview-'));
    const path = join(directory, 'test.sqlite');
    const { db } = fixture(path);
    const writer = new Database(path);
    try {
      drain(db);
      const before = prepareStrictV2ResumePreview(db, 'root', compatibility);
      const prepare = db.prepare.bind(db);
      let collections = 0;
      const spy = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
        if (sql.includes('SELECT root_id, protocol_version, engine_revision, launch_origin')) {
          collections += 1;
          if (collections === 3) {
            expect(db.inTransaction).toBe(true);
            setAppState(writer, 'config.global_budget_usd', '40');
          }
        }
        return prepare(sql);
      });
      const result = prepareStrictV2GenerationPricingPreview(db, 'root', compatibility, date);
      spy.mockRestore();
      expect(collections).toBeGreaterThanOrEqual(3);
      expect(result.preview).toEqual(before);
      expect(result.pricing?.ok).toBe(true);
      expect(prepareStrictV2ResumePreview(db, 'root', compatibility).previewToken).not.toBe(
        before.previewToken,
      );
    } finally {
      writer.close();
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('uses an existing caller transaction without ending it', () => {
    const { db } = fixture();
    try {
      drain(db);
      db.transaction(() => {
        const result = prepareStrictV2GenerationPricingPreview(db, 'root', compatibility, date);
        expect(db.inTransaction).toBe(true);
        expect(result.pricing?.ok).toBe(true);
      }).deferred();
      expect(db.inTransaction).toBe(false);
    } finally {
      db.close();
    }
  });
});
