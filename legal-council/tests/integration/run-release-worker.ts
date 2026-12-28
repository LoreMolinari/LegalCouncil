/**
 * Child process of the run release tests. `fixture-*` writes a run and exits, so that its recorded
 * PID is dead. `release` releases it, and can stop inside the transaction at a named write.
 */
import { writeSync } from 'node:fs';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { advanceTurn, createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { releaseRun } from '../../src/services/run-release.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const [path, mode, point] = process.argv.slice(2);
if (!path || !mode) throw new Error('Expected database and mode');

/** Everything the fixture records happened this long ago. */
function shiftClock(milliseconds: number): void {
  const RealDate = Date;
  globalThis.Date = class extends RealDate {
    constructor(...args: [] | [string | number]) {
      super(args.length === 0 ? RealDate.now() + milliseconds : args[0]);
    }
    static now(): number {
      return RealDate.now() + milliseconds;
    }
  } as DateConstructor;
}

/** A run with an open call, or with none (`clean`). `cost` is reported by a first, failed call. */
function fixture(clean: boolean, cost?: number): void {
  const { db, input } = strictV2InitialFixture(path);
  input.createdAt = new Date().toISOString();
  strictV2Write(db, () => createStrictV2InitialHistory(db, input));
  if (!clean) {
    const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
    const writes = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'nonce',
    });
    const write = (expectedRevision: number) => ({
      lease: { rootId: 'root', epoch: 1 },
      childId: 'child',
      expectedRevision,
    });
    const { procedure, root } = input.snapshot.run;
    const machine = createMachineState(procedure, root.profile, []);
    machine.status = 'running';
    const turn = advanceTurn(machine);
    if (!turn) throw new Error('Missing turn');
    const open = openStrictTurn(turn, () => 1);
    writes.openTurn(owner, write(1), save(machine, 1), open);
    writes.dispatchActor(owner, write(2), 0, 'call');
    if (cost !== undefined)
      writes.actorFailed(owner, write(3), 0, 'call', 'provider failed', {
        id: 'call',
        runId: 'child',
        provider: 'openai',
        model: 'm',
        costUsd: cost,
      });
  }
  db.close();
}

const POINTS: Record<string, string> = {
  attempt: "UPDATE OF state ON main.strict_v2_attempts WHEN NEW.state = 'orphaned'",
  journal: "INSERT ON main.strict_v2_journal WHEN NEW.operation_type = 'reservation_release'",
  charge: 'INSERT ON main.cost_events',
  child: "UPDATE OF status ON main.runs WHEN NEW.id = 'child'",
  root: "UPDATE OF status ON main.runs WHEN NEW.id = 'root'",
};

function block(text: string): void {
  writeSync(1, `${text}\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

function release(): void {
  const db = new Database(path, { fileMustExist: true });
  prepareStrictV2Writer(db);
  if (POINTS[point]) {
    db.function('crash_point', () => {
      block(point);
      return 0;
    });
    db.exec(`CREATE TEMP TRIGGER crash_point AFTER ${POINTS[point]}
      BEGIN SELECT crash_point(); END`);
  }
  try {
    releaseRun(db, 'root', new LaunchRegistry());
    writeSync(1, 'released\n');
  } catch (error) {
    writeSync(1, `refused: ${(error as Error).message}\n`);
  } finally {
    db.close();
  }
}

if (mode === 'release') {
  if (point === 'on-signal') {
    writeSync(1, 'ready\n');
    process.stdin.once('data', () => {
      release();
      process.stdin.destroy();
    });
  } else release();
} else {
  const agoMs = point === 'recent' ? 60_000 : point === 'future' ? -3_600_000 : 600_000;
  shiftClock(-agoMs);
  if (mode === 'fixture-open') fixture(false);
  else if (mode === 'fixture-clean') fixture(true);
  else if (mode === 'fixture-spent') fixture(false, 0.5);
  else if (mode === 'fixture-overspent') fixture(false, 3);
  else throw new Error('Unknown mode');
}
