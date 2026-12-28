import { afterEach, describe, expect, it, vi } from 'vitest';
import { adaptVerifiedStrictV2History } from '../../src/db/strict-v2-adapter-validated.js';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import * as classifier from '../../src/engine/outcome-classifier.js';
import type { ClassifiedOutcome } from '../../src/engine/outcome-classifier.js';
import { validateStrictV2ActiveHistory } from '../../src/engine/strict-validator-v2.js';
import { runStrictWorker } from '../../src/engine/strict-worker.js';
import { createStrictV2WorkerStore } from '../../src/services/strict-v2-experimental.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const binding = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};
const ruling = 'Dispositivo: Non è accertato alcun danno.';

/** Runs one ruling turn to completion, labelling it with `recordedLabel` when given. */
async function recordRuling(recordedLabel?: ClassifiedOutcome, content = ruling) {
  const { db, input } = strictV2InitialFixture();
  input.snapshot.run.procedure.phases[0].medium = 'ruling';
  strictV2Write(db, () => createStrictV2InitialHistory(db, input));
  const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
  const { store, writes } = createStrictV2WorkerStore(
    { db, generation: 1, processIdentity: owner.processIdentity, handshakeNonceId: 'nonce' },
    binding,
    owner,
  );
  if (recordedLabel) vi.spyOn(classifier, 'classifyDispositivo').mockReturnValue(recordedLabel);
  const result = await runStrictWorker({
    owner,
    lease: { rootId: 'root', epoch: 1 },
    store,
    writes,
    trusted: {
      validate: () => true as const,
      bind: () => ({
        callOnce: async () => ({
          content,
          isAiGenerated: true,
          tokens: { input: 1, output: 0, total: 1, source: 'provider' as const },
          costUsd: 0.000001,
          costComplete: true,
        }),
        drain: async () => {},
      }),
    },
  });
  vi.restoreAllMocks();
  expect(result.status).toBe('completed');
  return db;
}

function storedLabel(db: ReturnType<typeof strictV2InitialFixture>['db']): unknown {
  return db.prepare("SELECT normalized_outcome FROM run_outcomes WHERE id = 'child'").pluck().get();
}

afterEach(() => vi.restoreAllMocks());

describe('strict outcome labels across classifier revisions', () => {
  it('stores the disposition separately when the ruling has Markdown headings', async () => {
    const db = await recordRuling(
      undefined,
      '**Motivazione:**\nIl credito non è provato.\n\n## **Dispositivo**\nRigetta la domanda.',
    );
    try {
      expect(
        db
          .prepare(
            "SELECT dispositivo, motivazione, normalized_outcome FROM run_outcomes WHERE id = 'child'",
          )
          .get(),
      ).toMatchObject({
        dispositivo: 'Rigetta la domanda.',
        motivazione: 'Il credito non è provato.',
        normalized_outcome: 'unfavourable',
      });
      expect(
        validateStrictV2ActiveHistory(adaptVerifiedStrictV2History(db, 'root'), binding).ok,
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it('splits a ruling with a long run of spaces after a heading word in linear time', async () => {
    const started = performance.now();
    const db = await recordRuling(
      undefined,
      `Fatti${' '.repeat(65_536)}x\n\nDispositivo: Rigetta la domanda.`,
    );
    try {
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(
        db.prepare("SELECT dispositivo FROM run_outcomes WHERE id = 'child'").pluck().get(),
      ).toBe('Rigetta la domanda.');
      expect(
        validateStrictV2ActiveHistory(adaptVerifiedStrictV2History(db, 'root'), binding).ok,
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it('records the shared classifier label for a negated finding', async () => {
    const db = await recordRuling();
    try {
      expect(storedLabel(db)).toBe('unfavourable');
      expect(
        validateStrictV2ActiveHistory(adaptVerifiedStrictV2History(db, 'root'), binding).ok,
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it('still replays a history whose label came from the revision-1 classifier', async () => {
    // Revision 1 matched the participle "accertato" and ignored the negation.
    const db = await recordRuling('favourable');
    try {
      expect(storedLabel(db)).toBe('favourable');
      expect(
        validateStrictV2ActiveHistory(adaptVerifiedStrictV2History(db, 'root'), binding).ok,
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it('still replays a history whose label came from the revision-2 classifier', async () => {
    // Revision 2 read the beneficiary after "in favore di" as the party ordered to pay.
    const db = await recordRuling(
      'unfavourable',
      'Dispositivo: Condanna in favore dell’attore il convenuto al pagamento.',
    );
    try {
      expect(storedLabel(db)).toBe('unfavourable');
      expect(
        validateStrictV2ActiveHistory(adaptVerifiedStrictV2History(db, 'root'), binding).ok,
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it('still replays a history whose label came from the revision-3 classifier', async () => {
    // Revision 3 read "a carico dell'attore" as a beneficiary, so the costs order counted for the claim.
    const db = await recordRuling(
      'partial',
      'Dispositivo: Rigetta la domanda. Condanna alle spese di lite a carico dell’attore.',
    );
    try {
      expect(storedLabel(db)).toBe('partial');
      expect(
        validateStrictV2ActiveHistory(adaptVerifiedStrictV2History(db, 'root'), binding).ok,
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it('still replays a history whose label came from the revision-4 classifier', async () => {
    // Revision 4 read the party paid after the verb as the party ordered to pay.
    const db = await recordRuling(
      'unfavourable',
      'Dispositivo: Il convenuto è condannato a pagare l’attore.',
    );
    try {
      expect(storedLabel(db)).toBe('unfavourable');
      expect(
        validateStrictV2ActiveHistory(adaptVerifiedStrictV2History(db, 'root'), binding).ok,
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it('records the current label for a passive order to pay the claimant', async () => {
    const db = await recordRuling(
      undefined,
      'Dispositivo: Il convenuto è condannato a pagare l’attore.',
    );
    try {
      expect(storedLabel(db)).toBe('favourable');
      expect(
        validateStrictV2ActiveHistory(adaptVerifiedStrictV2History(db, 'root'), binding).ok,
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it('records the current label for a costs order against the claimant', async () => {
    const db = await recordRuling(
      undefined,
      'Dispositivo: Rigetta la domanda. L’attore, ai sensi dell’art. 91 c.p.c., è condannato alle spese.',
    );
    try {
      expect(storedLabel(db)).toBe('unfavourable');
      expect(
        validateStrictV2ActiveHistory(adaptVerifiedStrictV2History(db, 'root'), binding).ok,
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it('rejects a stored label that no classifier revision produces', async () => {
    const db = await recordRuling('partial');
    try {
      expect(
        validateStrictV2ActiveHistory(adaptVerifiedStrictV2History(db, 'root'), binding).ok,
      ).toBe(false);
    } finally {
      db.close();
    }
  });
});
