import { beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { prepareStrictV2OwnedConfiguredBootstrap } from '../../src/services/strict-v2-owned-configured-bootstrap.js';

const doubles = vi.hoisted(() => ({
  acquire: vi.fn(),
  bootstrap: vi.fn(),
  validate: vi.fn(),
}));

vi.mock('../../src/engine/strict-v2-initial-validator.js', () => ({
  validateStrictV2Initial: doubles.validate,
}));
vi.mock('../../src/services/strict-v2-owned-handoff.js', () => ({
  acquireStrictV2OwnedHandoff: doubles.acquire,
}));
vi.mock('../../src/services/strict-v2-configured-preparation.js', () => ({
  bootstrapStrictV2ConfiguredLaunch: doubles.bootstrap,
}));

describe('owned configured bootstrap', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('claims before reservation and uses detached evidence and child ownership', async () => {
    const db = {} as Database.Database;
    const prepared = {
      snapshot: { run: { root: { id: 'root' } } },
      checkpoints: [],
      pricingPolicy: {},
    } as unknown as Awaited<
      ReturnType<
        typeof import('../../src/services/strict-v2-configured-preparation.js').prepareStrictV2ConfiguredLaunch
      >
    >;
    const assertHeld = vi.fn();
    const handoff = {
      evidence: {
        pid: process.pid,
        rootId: prepared.snapshot.run.root.id,
        generation: 1,
        processIdentity: 'child',
        handshakeId: 'nonce',
      },
      databaseIdentity: 'database',
      assertHeld,
      releaseAfterDrain: vi.fn(),
    };
    doubles.acquire.mockResolvedValue(handoff);
    doubles.bootstrap.mockImplementation(
      (_db: Database.Database, _prepared: unknown, _owner: unknown, check: () => void) => check(),
    );
    const child = await prepareStrictV2OwnedConfiguredBootstrap(db, prepared);
    prepared.snapshot.run.root.id = 'changed';
    expect(doubles.acquire).toHaveBeenCalledWith(db, {
      rootId: handoff.evidence.rootId,
      generation: 1,
    });
    expect(doubles.bootstrap).not.toHaveBeenCalled();
    child.reserve();
    expect(doubles.bootstrap).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        snapshot: expect.objectContaining({
          run: expect.objectContaining({
            root: expect.objectContaining({ id: handoff.evidence.rootId }),
          }),
        }),
      }),
      { pid: process.pid, processIdentity: 'child', handshakeId: 'nonce' },
      assertHeld,
    );
    expect(assertHeld).toHaveBeenCalledTimes(2);
    expect(() => child.reserve()).toThrow(/already attempted/);
    expect(handoff.releaseAfterDrain).not.toHaveBeenCalled();
  });

  it('retains its claim and refuses a retry after an ambiguous reservation failure', async () => {
    const db = {} as Database.Database;
    const prepared = {
      snapshot: { run: { root: { id: 'root' } } },
      checkpoints: [],
      pricingPolicy: {},
    } as unknown as Awaited<
      ReturnType<
        typeof import('../../src/services/strict-v2-configured-preparation.js').prepareStrictV2ConfiguredLaunch
      >
    >;
    const handoff = {
      evidence: { pid: process.pid, processIdentity: 'child', handshakeId: 'nonce' },
      assertHeld: vi.fn(),
      releaseAfterDrain: vi.fn(),
    };
    doubles.acquire.mockResolvedValue(handoff);
    doubles.bootstrap.mockImplementation(() => {
      throw new Error('unknown reservation outcome');
    });
    const child = await prepareStrictV2OwnedConfiguredBootstrap(db, prepared);
    expect(() => child.reserve()).toThrow('unknown reservation outcome');
    expect(() => child.reserve()).toThrow(/already attempted/);
    expect(handoff.releaseAfterDrain).not.toHaveBeenCalled();
  });
});
