import http, { type ServerResponse } from 'node:http';
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { claimStrictV2Execution } from '../../src/db/strict-v2-execution-claim.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { sumRunningCaps } from '../../src/db/runs.js';
import { settleStrictV2Root } from '../../src/db/strict-v2-root-settlement.js';
import { createStrictV2WorkerReadStore } from '../../src/services/strict-v2-experimental.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { activeWorkerRoots, save } from '../../src/engine/strict-worker-state.js';
import { clearDraining, markDraining } from '../../src/engine/strict-worker-transport.js';
import type { StrictWorkerOptions } from '../../src/engine/strict-worker-contract.js';
import {
  runStrictV2ClaimedLifecycle,
  runStrictV2WithLifecycleDrain,
} from '../../src/services/strict-v2-lifecycle-drain.js';
import { deriveStrictProviderCredentialScope } from '../../src/services/strict-provider-credential-scope.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

let db: Database.Database;
const servers: http.Server[] = [];
const directories: string[] = [];
const key = 'test-key';

afterEach(async () => {
  db?.close();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.closeAllConnections();
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    ),
  );
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function fixturePath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'strict-v2-lifecycle-'));
  directories.push(directory);
  return join(directory, 'history.sqlite');
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function server(handler: (response: ServerResponse) => void): Promise<string> {
  const instance = http.createServer((_request, response) => handler(response));
  servers.push(instance);
  await new Promise<void>((resolve) => instance.listen(0, '127.0.0.1', resolve));
  const address = instance.address();
  if (!address || typeof address === 'string') throw new Error('No listening address');
  return `http://127.0.0.1:${address.port}/v1`;
}

function fixture(baseUrl: string): StrictWorkerOptions {
  const initial = strictV2InitialFixture(fixturePath());
  db = initial.db;
  const scope = deriveStrictProviderCredentialScope({ provider: 'litellm', baseUrl, apiKey: key });
  initial.input.snapshot.run.provider = {
    ...initial.input.snapshot.run.provider,
    provider: 'litellm',
    baseUrl,
    credentialScope: scope,
  };
  db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(process.pid);
  strictV2Write(db, () => createStrictV2InitialHistory(db, initial.input));
  const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
  return {
    owner,
    lease: { rootId: 'root', epoch: 1 },
    store: createStrictV2WorkerReadStore(db, {
      engineRevision: 'strict-worker-v1',
      pricingVersion: 'token-v1',
      credentialScope: scope,
    }),
    writes: strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: owner.processIdentity,
      handshakeNonceId: owner.handshakeId,
    }),
    trusted: {
      validate: () => true,
      bind: () => {
        throw new Error('must not bind');
      },
    },
  };
}

function mockFixture(extraTurn = false): StrictWorkerOptions {
  const initial = strictV2InitialFixture(fixturePath());
  db = initial.db;
  initial.input.snapshot.run.provider = {
    ...initial.input.snapshot.run.provider,
    provider: 'mock',
    baseUrl: '',
    model: 'mock',
    credentialScope: '',
  };
  initial.input.snapshot.pricing.inputUsdPerMillion = 0;
  initial.input.snapshot.pricing.outputUsdPerMillion = 0;
  initial.input.snapshot.run.pricing = { ...initial.input.snapshot.pricing };
  if (extraTurn) {
    initial.input.snapshot.run.procedure.phases[0].turns.push({
      actor: 'a',
      act: 'reply',
      when: 'true',
    });
    const machine = createMachineState(
      initial.input.snapshot.run.procedure,
      initial.input.snapshot.run.root.profile,
      [],
    );
    machine.status = 'running';
    initial.input.checkpoints[0].machine = save(machine, 0);
  }
  db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(process.pid);
  strictV2Write(db, () => createStrictV2InitialHistory(db, initial.input));
  const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
  return {
    owner,
    lease: { rootId: 'root', epoch: 1 },
    store: createStrictV2WorkerReadStore(db, {
      engineRevision: 'strict-worker-v1',
      pricingVersion: 'token-v1',
      credentialScope: '',
    }),
    writes: strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: owner.processIdentity,
      handshakeNonceId: owner.handshakeId,
    }),
    trusted: {
      validate: () => true,
      bind: () => {
        throw new Error('must not bind');
      },
    },
  };
}

function respond(response: ServerResponse): void {
  response.end(
    JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'answer' } }],
      usage: { prompt_tokens: 0, completion_tokens: 0 },
    }),
  );
}

describe('strict v2 lifecycle drain', () => {
  it('holds the claim before reservation through dispatch and releases it after drain', async () => {
    const options = mockFixture();
    const other = new (await import('better-sqlite3')).default(db.name);
    const dispatch = options.writes.dispatchActor;
    const reserve = vi.fn(() => {
      expect(() => claimStrictV2Execution(other, 'root')).toThrow();
      return 'reservation';
    });
    options.writes.dispatchActor = (...args) => {
      expect(() => claimStrictV2Execution(other, 'root')).toThrow();
      return dispatch(...args);
    };
    try {
      expect(
        await runStrictV2ClaimedLifecycle(db, 'root', reserve, (reservation) => {
          expect(reservation).toBe('reservation');
          expect(() => claimStrictV2Execution(other, 'root')).toThrow();
          return options;
        }),
      ).toMatchObject({ status: 'completed' });
      expect(reserve).toHaveBeenCalledOnce();
      const claim = claimStrictV2Execution(other, 'root');
      claim.release();
      expect(sumRunningCaps(db)).toBe(2);
    } finally {
      other.close();
    }
  });

  it('does not reserve when a competing process owns the claim', async () => {
    const options = mockFixture();
    const other = new (await import('better-sqlite3')).default(db.name);
    const claim = claimStrictV2Execution(other, 'root');
    const reserve = vi.fn();
    try {
      await expect(
        runStrictV2ClaimedLifecycle(db, 'root', reserve, () => options),
      ).rejects.toThrow();
      expect(reserve).not.toHaveBeenCalled();
      expect(db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
    } finally {
      claim.release();
      other.close();
    }
  });

  it('retains the claim if reservation throws or worker setup fails', async () => {
    const options = mockFixture();
    const firstDb = db;
    const other = new (await import('better-sqlite3')).default(db.name);
    try {
      await expect(
        runStrictV2ClaimedLifecycle(
          db,
          'root',
          () => {
            throw new Error('reservation outcome unknown');
          },
          () => options,
        ),
      ).rejects.toThrow('reservation outcome unknown');
      expect(() => claimStrictV2Execution(other, 'root')).toThrow();
      expect(await runStrictV2WithLifecycleDrain(db, options)).toMatchObject({
        status: 'error',
        reason: 'Worker already active',
      });
    } finally {
      other.close();
    }

    mockFixture();
    const secondDb = db;
    const competitor = new (await import('better-sqlite3')).default(secondDb.name);
    try {
      expect(
        await runStrictV2ClaimedLifecycle(
          secondDb,
          'root',
          () => true,
          () => {
            throw new Error('worker setup failed');
          },
        ),
      ).toMatchObject({ status: 'undrained' });
      expect(() => claimStrictV2Execution(competitor, 'root')).toThrow();
      expect(sumRunningCaps(secondDb)).toBe(2);
    } finally {
      competitor.close();
      firstDb.close();
    }
  });

  it('refuses before validation or dispatch while another execution owns the root', async () => {
    const options = mockFixture();
    const validate = vi.fn(options.trusted.validate);
    options.trusted.validate = validate;
    const other = new (await import('better-sqlite3')).default(db.name);
    const claim = claimStrictV2Execution(other, 'root');
    try {
      expect(await runStrictV2WithLifecycleDrain(db, options)).toEqual({
        status: 'error',
        reason: 'Worker execution claim unavailable',
      });
      expect(validate).not.toHaveBeenCalled();
      expect(db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
      expect(sumRunningCaps(db)).toBe(2);
    } finally {
      claim.release();
      other.close();
    }
    expect((await runStrictV2WithLifecycleDrain(db, options)).status).toBe('completed');
  });

  it('publishes a local mock drain without invoking a supplied binder', async () => {
    const options = mockFixture();
    const bind = vi.fn(options.trusted.bind);
    options.trusted.bind = bind;
    expect((await runStrictV2WithLifecycleDrain(db, options)).status).toBe('completed');
    expect(bind).not.toHaveBeenCalled();
    expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('drained');
    expect(sumRunningCaps(db)).toBe(2);
    expect(() => settleStrictV2Root(db, 'root')).toThrow(/reservation retained/);
  });

  it('drains a stop before dispatch without releasing the reservation', async () => {
    const options = mockFixture();
    const controller = new AbortController();
    controller.abort();
    options.signal = controller.signal;
    expect(await runStrictV2WithLifecycleDrain(db, options)).toMatchObject({ status: 'stopped' });
    expect(db.prepare('SELECT count(*) FROM strict_v2_call_receipts').pluck().get()).toBe(0);
    expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('drained');
    expect(sumRunningCaps(db)).toBe(2);
    expect(() => settleStrictV2Root(db, 'root')).toThrow(/reservation retained/);
  });

  it('does not send or publish a drain if stopped after dispatch is recorded', async () => {
    let requests = 0;
    const baseUrl = await server((response) => {
      requests++;
      respond(response);
    });
    const options = fixture(baseUrl);
    const controller = new AbortController();
    options.signal = controller.signal;
    const dispatch = options.writes.dispatchActor;
    options.writes.dispatchActor = (...args) => {
      const result = dispatch(...args);
      controller.abort();
      return result;
    };
    const other = new (await import('better-sqlite3')).default(db.name);
    try {
      expect((await runStrictV2WithLifecycleDrain(db, options, key)).status).toBe('uncertain');
      expect(requests).toBe(0);
      expect(db.prepare('SELECT phase FROM strict_v2_call_receipts').pluck().all()).toContain(
        'dispatch',
      );
      expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('active');
      expect(() => claimStrictV2Execution(other, 'root')).toThrow();
      expect(sumRunningCaps(db)).toBe(2);
    } finally {
      other.close();
    }
  });

  it('waits for an active request after stop and retains uncertain work', async () => {
    const entered = deferred();
    let response!: ServerResponse;
    const baseUrl = await server((incoming) => {
      response = incoming;
      entered.resolve();
    });
    const options = fixture(baseUrl);
    const controller = new AbortController();
    options.signal = controller.signal;
    let finished = false;
    const execution = runStrictV2WithLifecycleDrain(db, options, key).finally(() => {
      finished = true;
    });
    await entered.promise;
    controller.abort();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(finished).toBe(false);
    expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('active');
    expect(sumRunningCaps(db)).toBe(2);
    respond(response);
    expect((await execution).status).toBe('uncertain');
    expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('active');
    expect(sumRunningCaps(db)).toBe(2);
  });

  it('owns dispatch and retains the reservation until the real HTTP request closes', async () => {
    const entered = deferred();
    let response!: ServerResponse;
    let requests = 0;
    const baseUrl = await server((incoming) => {
      requests++;
      response = incoming;
      entered.resolve();
    });
    const options = fixture(baseUrl);
    const bind = vi.fn(options.trusted.bind);
    options.trusted.bind = bind;
    const execution = runStrictV2WithLifecycleDrain(db, options, key);
    try {
      await entered.promise;
      expect(bind).not.toHaveBeenCalled();
      expect(requests).toBe(1);
      expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('active');
      expect(sumRunningCaps(db)).toBe(2);
      expect(() => settleStrictV2Root(db, 'root')).toThrow(/reservation retained/);
      expect((await runStrictV2WithLifecycleDrain(db, options, key)).status).toBe('error');
    } finally {
      respond(response);
    }
    expect(await execution).toMatchObject({
      status: 'uncertain',
      reason: 'Provider cost incomplete',
    });
    expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('active');
    expect(sumRunningCaps(db)).toBe(2);
    expect(() => settleStrictV2Root(db, 'root')).toThrow(/reservation retained/);
    expect(bind).not.toHaveBeenCalled();
  });

  it('refuses the HTTP send when the lease is fenced after dispatch is recorded', async () => {
    let requests = 0;
    const baseUrl = await server((response) => {
      requests++;
      respond(response);
    });
    const options = fixture(baseUrl);
    const dispatchActor = options.writes.dispatchActor;
    options.writes.dispatchActor = (...args) => {
      const dispatched = dispatchActor(...args);
      db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(process.pid + 1);
      return dispatched;
    };

    expect((await runStrictV2WithLifecycleDrain(db, options, key)).status).toBe('uncertain');
    expect(requests).toBe(0);
    expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('active');
    expect(db.prepare('SELECT phase FROM strict_v2_call_receipts').pluck().all()).toEqual([
      'dispatch',
    ]);
    expect(sumRunningCaps(db)).toBe(2);
    expect(() => settleStrictV2Root(db, 'root')).toThrow(/reservation retained/);
  });

  it('rechecks the fenced lease before the mock transport sends', async () => {
    const options = mockFixture();
    const dispatchActor = options.writes.dispatchActor;
    options.writes.dispatchActor = (...args) => {
      const dispatched = dispatchActor(...args);
      db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(process.pid + 1);
      return dispatched;
    };

    expect((await runStrictV2WithLifecycleDrain(db, options)).status).toBe('uncertain');
    expect(db.prepare('SELECT phase FROM strict_v2_call_receipts').pluck().all()).toEqual([
      'dispatch',
    ]);
    expect(db.prepare('SELECT count(*) FROM transcripts').pluck().get()).toBe(0);
    expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('active');
    expect(sumRunningCaps(db)).toBe(2);
  });

  it('excludes duplicate module instances while a request is active', async () => {
    const entered = deferred();
    let response!: ServerResponse;
    let requests = 0;
    const baseUrl = await server((incoming) => {
      requests++;
      response = incoming;
      entered.resolve();
    });
    const options = fixture(baseUrl);
    const duplicatePath = '../../src/services/strict-v2-lifecycle-drain.js?duplicate';
    const duplicate = (await import(
      duplicatePath
    )) as typeof import('../../src/services/strict-v2-lifecycle-drain.js');
    const execution = runStrictV2WithLifecycleDrain(db, options, key);
    try {
      await entered.promise;
      expect(await duplicate.runStrictV2WithLifecycleDrain(db, options, key)).toEqual({
        status: 'error',
        reason: 'Worker already active',
      });
      expect(requests).toBe(1);
    } finally {
      respond(response);
    }
    expect((await execution).status).toBe('uncertain');
    expect(sumRunningCaps(db)).toBe(2);
  });

  it('retains the active attempt after a truncated response', async () => {
    const baseUrl = await server((response) => {
      response.writeHead(200, { 'content-length': '1000' });
      response.write('partial');
      setImmediate(() => response.socket?.destroy());
    });
    const options = fixture(baseUrl);
    expect((await runStrictV2WithLifecycleDrain(db, options, key)).status).toBe('uncertain');
    expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('active');
    expect(sumRunningCaps(db)).toBe(2);
  });

  it('keeps the reservation when drain publication rolls back', async () => {
    const options = mockFixture();
    db.exec(`CREATE TEMP TRIGGER reject_drain BEFORE UPDATE OF state ON main.strict_v2_attempts
      BEGIN SELECT RAISE(ABORT, 'publication failed'); END;`);
    expect((await runStrictV2WithLifecycleDrain(db, options)).status).toBe('undrained');
    expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('active');
    expect(sumRunningCaps(db)).toBe(2);
  });

  it('retains the claim when the root reservation changes before drain publication', async () => {
    const options = mockFixture();
    const finishChild = options.writes.finishChild;
    options.writes.finishChild = (...args) => {
      const checkpoint = finishChild(...args);
      db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(process.pid + 1);
      return checkpoint;
    };
    const other = new (await import('better-sqlite3')).default(db.name);
    try {
      expect(await runStrictV2WithLifecycleDrain(db, options)).toEqual({
        status: 'undrained',
        reason: 'Transport drain publication unavailable',
      });
      expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('active');
      expect(
        db
          .prepare("SELECT count(*) FROM strict_v2_journal WHERE operation_type = 'drain'")
          .pluck()
          .get(),
      ).toBe(0);
      expect(() => claimStrictV2Execution(other, 'root')).toThrow();
      expect(sumRunningCaps(db)).toBe(2);
    } finally {
      other.close();
    }
  });

  it('retains the active attempt when clean-checkpoint drain publication fails', async () => {
    const options = mockFixture(true);
    options.interruptAfterCheckpoint = () => true;
    db.exec(`CREATE TEMP TRIGGER reject_drain BEFORE UPDATE OF state ON main.strict_v2_attempts
      BEGIN SELECT RAISE(ABORT, 'publication failed'); END;`);
    expect(await runStrictV2WithLifecycleDrain(db, options)).toEqual({
      status: 'undrained',
      reason: 'Transport drain publication unavailable',
    });
    expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('active');
    expect(
      db
        .prepare("SELECT count(*) FROM strict_v2_journal WHERE operation_type = 'drain'")
        .pluck()
        .get(),
    ).toBe(0);
    expect(sumRunningCaps(db)).toBe(2);
  });

  it('does not drain an ordinary validation error', async () => {
    const options = mockFixture();
    options.trusted.validate = () => {
      throw new Error('invalid history');
    };
    expect(await runStrictV2WithLifecycleDrain(db, options)).toEqual({
      status: 'error',
      reason: 'Snapshot or checkpoint validation failed',
    });
    expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().get()).toBe('active');
    expect(sumRunningCaps(db)).toBe(2);
    expect(await runStrictV2WithLifecycleDrain(db, options)).toEqual({
      status: 'error',
      reason: 'Worker already active',
    });
    const other = new (await import('better-sqlite3')).default(db.name);
    try {
      expect(() => claimStrictV2Execution(other, 'root')).toThrow();
    } finally {
      other.close();
    }
  });

  it('keeps an uncertain root claimed without blocking another root or database', async () => {
    const firstOptions = mockFixture();
    const firstDb = db;
    firstOptions.trusted.validate = () => {
      throw new Error('invalid history');
    };
    expect(await runStrictV2WithLifecycleDrain(firstDb, firstOptions)).toEqual({
      status: 'error',
      reason: 'Snapshot or checkpoint validation failed',
    });

    const otherRoot = claimStrictV2Execution(firstDb, 'other-root');
    try {
      expect(() => claimStrictV2Execution(firstDb, 'root')).toThrow();
      const secondOptions = mockFixture();
      expect((await runStrictV2WithLifecycleDrain(db, secondOptions)).status).toBe('completed');
      expect(await runStrictV2WithLifecycleDrain(firstDb, firstOptions)).toEqual({
        status: 'error',
        reason: 'Worker already active',
      });
      expect(sumRunningCaps(firstDb)).toBe(2);
    } finally {
      otherRoot.release();
      firstDb.close();
    }
  });

  it('binds retained worker guards to the canonical database, ignoring caller scope', async () => {
    const firstOptions = mockFixture();
    const firstDb = db;
    const firstIdentity = realpathSync(firstDb.name);
    firstOptions.executionScope = 'shared-caller-scope';
    markDraining();
    try {
      expect((await runStrictV2WithLifecycleDrain(firstDb, firstOptions)).status).toBe('undrained');
    } finally {
      clearDraining();
    }
    expect(activeWorkerRoots.has(JSON.stringify([firstIdentity, 'root']))).toBe(true);
    expect(activeWorkerRoots.has(JSON.stringify(['shared-caller-scope', 'root']))).toBe(false);
    const alias = join(directories[directories.length - 1], 'alias.sqlite');
    symlinkSync(firstDb.name, alias);
    const aliasDb = new (await import('better-sqlite3')).default(alias);
    try {
      expect(await runStrictV2WithLifecycleDrain(aliasDb, firstOptions)).toEqual({
        status: 'error',
        reason: 'Worker already active',
      });
      const secondOptions = mockFixture();
      secondOptions.executionScope = 'shared-caller-scope';
      expect((await runStrictV2WithLifecycleDrain(db, secondOptions)).status).toBe('completed');
      expect(activeWorkerRoots.has(JSON.stringify([firstIdentity, 'root']))).toBe(true);
    } finally {
      aliasDb.close();
      firstDb.close();
    }
  });

  it('preserves the original identity despite caller mutation during dispatch', async () => {
    const entered = deferred();
    let response!: ServerResponse;
    const baseUrl = await server((incoming) => {
      response = incoming;
      entered.resolve();
    });
    const options = fixture(baseUrl);
    const execution = runStrictV2WithLifecycleDrain(db, options, key);
    try {
      await entered.promise;
      options.lease.rootId = 'other';
      options.owner.processIdentity = 'other-process';
      options.owner.handshakeId = 'other-nonce';
    } finally {
      respond(response);
    }
    expect((await execution).status).toBe('uncertain');
    expect(db.prepare('SELECT root_id, state FROM strict_v2_attempts').get()).toEqual({
      root_id: 'root',
      state: 'active',
    });
  });
});
