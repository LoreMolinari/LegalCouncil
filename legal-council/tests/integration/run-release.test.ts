/** Releasing a stuck run on file-backed databases whose recorded processes have really ended. */

import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eraseCase } from '../../src/db/case-erasure.js';
import { sumRunSpends } from '../../src/db/run-reads.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { admitExperimentalStrictV2 } from '../../src/db/strict-v2-admission.js';
import { prepareStrictV2Writer, strictV2Write } from '../../src/db/strict-v2-connection.js';
import { claimStrictV2Execution } from '../../src/db/strict-v2-execution-claim.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import { claimStrictV2Parent } from '../../src/db/strict-v2-parent-claim.js';
import { admitStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-admission.js';
import { bindStrictV2Prespawn } from '../../src/db/strict-v2-prespawn-binding.js';
import { previewStrictV2 } from '../../src/db/strict-v2-preview.js';
import { reserveStrictV2ResumeCap } from '../../src/db/strict-v2-reservation.js';
import { settleStrictV2OfflineMock } from '../../src/db/strict-v2-root-settlement.js';
import { strictV2WorkerWrites } from '../../src/db/strict-v2-worker-writes.js';
import { validateStrictV2History } from '../../src/engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../../src/engine/strict-validator-v2-generations.js';
import { readStrictV2AdmissionBudget } from '../../src/services/global-budget.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { recoverOrphanedRuns } from '../../src/services/run-recovery.js';
import { previewRunRelease, releaseRun } from '../../src/services/run-release.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from '../db/strict-v2-accepted-fixture.js';

const script = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const viteNode = script('../../node_modules/vite-node/vite-node.mjs');
const releaseWorker = script('./run-release-worker.ts');
const settlementWorker = script('./strict-v2-settlement-crash-worker.ts');
const MINUTE = 60_000;
const generations = { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory };
const admission = {
  compatibility: {
    engineRevision: 'strict-worker-v1' as const,
    pricingVersion: 'token-v1' as const,
    credentialScope: 'account:1',
  },
  validate: validateStrictV2History,
  generations,
  validateGenerations: validateStrictV2GenerationPolicy,
};
const STRICT_EVIDENCE = [
  'strict_v2_journal',
  'strict_v2_operation_receipts',
  'strict_v2_call_receipts',
  'strict_v2_checkpoints',
];

let directory: string;
let path: string;
let db: Database.Database;
let children: ChildProcessWithoutNullStreams[];

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'run-release-'));
  path = join(directory, 'history.sqlite');
  children = [];
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const child of children) await kill(child);
  if (db?.open) db.close();
  rmSync(directory, { recursive: true, force: true });
});

function open(): Database.Database {
  db = new Database(path);
  prepareStrictV2Writer(db);
  db.pragma('busy_timeout = 50');
  return db;
}

/** Run a fixture process to its end and return its PID, which is dead by then. */
function fixture(worker: string, ...args: string[]): number {
  const made = spawnSync(process.execPath, [viteNode, worker, path, ...args], { encoding: 'utf8' });
  if (made.status !== 0) throw new Error(`Fixture failed: ${made.stderr}`);
  open();
  return made.pid;
}

function start(worker: string, ...args: string[]): ChildProcessWithoutNullStreams {
  const child = spawn(process.execPath, [viteNode, worker, path, ...args]);
  children.push(child);
  return child;
}

async function line(child: ChildProcessWithoutNullStreams): Promise<string> {
  const [chunk] = await once(child.stdout, 'data');
  return String(chunk).trim();
}

async function kill(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
}

const release = (now?: number) => releaseRun(db, 'root', new LaunchRegistry(), now);
const statuses = () => db.prepare('SELECT id, status FROM runs ORDER BY id DESC').all();
const held = [
  { id: 'root', status: 'running' },
  { id: 'child', status: 'running' },
];
const ended = [
  { id: 'root', status: 'errored' },
  { id: 'child', status: 'errored' },
];
const rows = (table: string) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
const spend = () => sumRunSpends(db, ['root']).get('root');
const charges = () =>
  db.prepare("SELECT * FROM cost_events WHERE provider = 'conservative-charge'").all();

/** Make this process look dead, for fixtures it wrote itself. */
function pretendDead(): void {
  vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  });
}

describe('releasing a run whose worker died during a call', () => {
  it.each([false, true])('ends it and counts the full cap (recovered first: %s)', (recovered) => {
    fixture(releaseWorker, 'fixture-open');
    if (recovered) expect(recoverOrphanedRuns(db, new LaunchRegistry())).toBe(0);
    const before = STRICT_EVIDENCE.map(rows);
    expect(sumRunningCaps(db)).toBe(2);

    expect(release()).toEqual({ capUsd: 2, recordedSpendUsd: 0, conservativeChargeUsd: 2 });

    expect(sumRunningCaps(db)).toBe(0);
    expect(statuses()).toEqual(ended);
    expect(db.prepare('SELECT DISTINCT error_message FROM runs').pluck().all() as string[]).toEqual(
      [expect.stringMatching(/^released by the user: .* full cost cap counts as spent/)],
    );
    expect(spend()).toBe(2);
    expect(charges()).toMatchObject([
      { run_id: 'root', model: 'released-reservation', cost_usd: 2, input_tokens: null },
    ]);
    // Evidence is only ever appended to.
    STRICT_EVIDENCE.map(rows).forEach((after, index) =>
      expect(after.slice(0, before[index].length)).toEqual(before[index]),
    );
    expect(db.prepare('SELECT state FROM strict_v2_attempts').pluck().all()).toEqual(['orphaned']);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(() => release()).toThrow('Run root was already released.');
    expect(eraseCase(db, 'case')).toBe('erased');
  });

  it('adds only what is missing up to the cap', () => {
    fixture(releaseWorker, 'fixture-spent');
    expect(release()).toEqual({ capUsd: 2, recordedSpendUsd: 0.5, conservativeChargeUsd: 1.5 });
    expect(spend()).toBe(2);
  });

  it('adds nothing when the recorded spend already passed the cap, and still blocks reuse', () => {
    fixture(releaseWorker, 'fixture-overspent');
    expect(release()).toEqual({ capUsd: 2, recordedSpendUsd: 3, conservativeChargeUsd: 0 });
    expect(spend()).toBe(3);
    expect(charges()).toEqual([]);
    expect(() => release()).toThrow(/already released/);
    expect(() => strictV2Write(db, () => reserveStrictV2ResumeCap(db, 'root', 2, 50))).toThrow(
      'Strict v2 reservation was released',
    );
  });

  it('keeps the status a finished sub-run reached', () => {
    fixture(settlementWorker, 'fixture-terminal');
    expect(() => release()).toThrow(/This attempt was noted/);
    release(Date.now() + 6 * MINUTE);
    expect(statuses()).toEqual([
      { id: 'root', status: 'errored' },
      { id: 'child', status: 'stopped' },
    ]);
  });
});

describe('refusals', () => {
  function refused(message: RegExp, runId = 'root', registry = new LaunchRegistry()): void {
    const before = ['runs', 'cost_events', 'strict_v2_attempts', ...STRICT_EVIDENCE].map(rows);
    expect(() => releaseRun(db, runId, registry)).toThrow(message);
    expect(() => previewRunRelease(db, runId, registry)).toThrow(message);
    expect(['runs', 'cost_events', 'strict_v2_attempts', ...STRICT_EVIDENCE].map(rows)).toEqual(
      before,
    );
  }

  it('refuses unknown, sub-run, legacy, finished and registered runs', () => {
    fixture(releaseWorker, 'fixture-open');
    refused(/^Run not found: nope$/, 'nope');
    refused(/^child is a sub-run\. Release its run instead: root$/, 'child');
    db.exec(`INSERT INTO runs (id, case_id, status, cost_cap_usd, owner_pid)
      VALUES ('legacy', 'case', 'running', 1, 2147483640), ('done', 'case', 'completed', 1, NULL)`);
    refused(/started by an older version/, 'legacy');
    refused(/^Run done is completed and holds no reservation/, 'done');
    const registry = new LaunchRegistry();
    registry.register('root', { stopGracefully: () => {}, done: Promise.resolve() });
    refused(/active in this process/, 'root', registry);
  });

  it('refuses while any recorded process is alive or cannot be checked', () => {
    const pid = fixture(releaseWorker, 'fixture-open');
    db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(process.pid);
    refused(/still running, or cannot be shown to have ended/);
    db.prepare("UPDATE runs SET owner_pid = NULL WHERE id = 'root'").run();
    refused(/still running, or cannot be shown to have ended/);
    db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(pid);
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('denied'), { code: 'EPERM' });
    });
    refused(/still running, or cannot be shown to have ended/);
  });

  it('refuses while the worker is alive although the owner is dead', () => {
    const pid = fixture(releaseWorker, 'fixture-open');
    db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'").run(pid + 1);
    vi.spyOn(process, 'kill').mockImplementation((target) => {
      if (target === pid) return true;
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    });
    refused(/still running, or cannot be shown to have ended/);
  });

  it.each([
    ['execution', claimStrictV2Execution],
    ['parent', claimStrictV2Parent],
  ])('refuses while another holder has the %s claim', (_name, take) => {
    fixture(releaseWorker, 'fixture-open');
    const claim = take(db, 'root');
    expect(() => release()).toThrow(/Another process is working on run root/);
    expect(statuses()).toEqual(held);
    claim.release();
    release();
    expect(statuses()).toEqual(ended);
  });
});

describe('damaged run records', () => {
  it('refuses a run whose owner is not its worker, and changes nothing', () => {
    fixture(releaseWorker, 'fixture-open');
    db.prepare("UPDATE runs SET owner_pid = 2147483639 WHERE id = 'root'").run();
    const before = ['runs', 'cost_events', 'strict_v2_attempts', ...STRICT_EVIDENCE].map(rows);
    expect(() => release()).toThrow(/incomplete or inconsistent/);
    expect(['runs', 'cost_events', 'strict_v2_attempts', ...STRICT_EVIDENCE].map(rows)).toEqual(
      before,
    );
  });
});

describe('waiting for the run to be quiet', () => {
  it('refuses within five minutes of the last activity', () => {
    fixture(releaseWorker, 'fixture-open', 'recent');
    expect(() => release()).toThrow(/activity less than 5 minutes ago.*Wait 5 minutes/);
    expect(statuses()).toEqual(held);
    release(Date.now() + 5 * MINUTE);
    expect(statuses()).toEqual(ended);
  });

  it('times a run with future times from the first attempt instead of blocking it for good', () => {
    fixture(releaseWorker, 'fixture-open', 'future');
    const now = Date.now();
    expect(() => release(now)).toThrow(/missing or in the future.*This attempt was noted/);
    expect(() => release(now + 4 * MINUTE)).toThrow(/missing or in the future/);
    // The clock went back again: the note itself is now in the future and starts over.
    expect(() => release(now - MINUTE)).toThrow(/missing or in the future/);
    expect(() => release(now + 3 * MINUTE)).toThrow(/missing or in the future/);
    expect(statuses()).toEqual(held);
    release(now + 4 * MINUTE);
    expect(statuses()).toEqual(ended);
    expect(rows('app_state')).toEqual([]);
  });

  it('starts over when the run records something new', () => {
    fixture(releaseWorker, 'fixture-open', 'future');
    const now = Date.now();
    expect(() => release(now)).toThrow(/noted/);
    db.prepare("UPDATE runs SET heartbeat_at = '2999-01-01T00:00:00.000Z' WHERE id = 'root'").run();
    expect(() => release(now + 6 * MINUTE)).toThrow(/noted/);
    release(now + 11 * MINUTE);
  });

  it('leaves no note behind when the run ends another way and its case is deleted', () => {
    fixture(releaseWorker, 'fixture-open', 'future');
    expect(() => release()).toThrow(/noted/);
    const notes = () =>
      db.prepare("SELECT key FROM app_state WHERE key LIKE 'run_release.%'").pluck().all();
    expect(notes()).toHaveLength(1);
    db.exec(
      "UPDATE runs SET status = 'errored'; UPDATE strict_v2_attempts SET state = 'orphaned', ended_at = started_at",
    );
    expect(eraseCase(db, 'case')).toBe('erased');
    expect(notes()).toEqual([]);
  });
});

describe('crashes and races', () => {
  it.each(['attempt', 'journal', 'charge', 'child', 'root'])(
    'leaves the reservation whole when killed after the %s write',
    async (point) => {
      fixture(releaseWorker, 'fixture-open');
      const before = ['runs', 'cost_events', 'strict_v2_attempts', ...STRICT_EVIDENCE].map(rows);
      db.close();
      const worker = start(releaseWorker, 'release', point);
      expect(await line(worker)).toBe(point);
      await kill(worker);
      open();
      expect(['runs', 'cost_events', 'strict_v2_attempts', ...STRICT_EVIDENCE].map(rows)).toEqual(
        before,
      );
      release();
      expect(statuses()).toEqual(ended);
      expect(charges()).toHaveLength(1);
    },
  );

  it('lets only one of two concurrent releases through', async () => {
    fixture(releaseWorker, 'fixture-open');
    const workers = [1, 2].map(() => start(releaseWorker, 'release', 'on-signal'));
    expect(await Promise.all(workers.map(line))).toEqual(['ready', 'ready']);
    const results = workers.map(line);
    workers.forEach((worker) => worker.stdin.write('go\n'));
    const texts = await Promise.all(results);
    expect(texts.filter((text) => text === 'released')).toHaveLength(1);
    expect(texts.find((text) => text !== 'released')).toMatch(
      /^refused: (Run root was already released|Another process is working)/,
    );
    expect(charges()).toHaveLength(1);
    expect(spend()).toBe(2);
  });

  it('refuses every write of a late worker', () => {
    const { db: own, input } = strictV2InitialFixture(path);
    db = own;
    strictV2Write(db, () => createStrictV2InitialHistory(db, input));
    pretendDead();
    expect(() => release()).toThrow(/noted/);
    release(Date.now() + 6 * MINUTE);
    vi.restoreAllMocks();
    const before = [...STRICT_EVIDENCE, 'cost_events', 'transcripts'].map(rows);
    const late = strictV2WorkerWrites({
      db,
      generation: 1,
      processIdentity: 'test-process',
      handshakeNonceId: 'nonce',
    });
    expect(() =>
      late.dispatchActor(
        { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' },
        { lease: { rootId: 'root', epoch: 1 }, childId: 'child', expectedRevision: 1 },
        0,
        'late-call',
      ),
    ).toThrow(/Lease verification failed/);
    expect([...STRICT_EVIDENCE, 'cost_events', 'transcripts'].map(rows)).toEqual(before);
  });
});

describe('settlement and release', () => {
  const lease = (workerPid: number) => ({
    rootId: 'root',
    generation: 1,
    workerPid,
    processIdentity: 'test-process',
    handshakeNonceId: 'nonce',
  });
  const later = () => Date.now() + 6 * MINUTE;

  it('refuses a release after settlement', async () => {
    const pid = fixture(settlementWorker, 'fixture-terminal');
    expect(() => release()).toThrow(/noted/);
    const worker = start(settlementWorker, 'committed', String(pid));
    expect(await line(worker)).toBe('committed');
    expect(() => release(later())).toThrow('Run root is stopped and holds no reservation.');
    expect(charges()).toEqual([]);
  });

  it('refuses a release while settlement is writing, and allows it if settlement dies', async () => {
    const pid = fixture(settlementWorker, 'fixture-terminal');
    expect(() => release()).toThrow(/noted/);
    const worker = start(settlementWorker, 'root', String(pid));
    expect(await line(worker)).toBe('root');
    expect(() => release(later())).toThrow(/Another process is working on run root/);
    await kill(worker);
    release(later());
    expect(rows('strict_v2_final_settlements')).toEqual([]);
    expect(spend()).toBe(2);
  });

  it('refuses settlement after a release, by its own check', () => {
    const pid = fixture(settlementWorker, 'fixture-terminal');
    expect(() => release()).toThrow(/noted/);
    release(later());
    const after = rows('runs');
    expect(() => settleStrictV2OfflineMock(db, lease(pid), generations)).toThrow(
      'Strict v2 settlement unavailable; reservation retained',
    );
    expect(rows('runs')).toEqual(after);
    // Even with every status put back, the release event alone refuses it before any replay.
    db.exec("UPDATE runs SET status = 'running', completed_at = NULL, error_message = NULL");
    expect(() => settleStrictV2OfflineMock(db, lease(pid), generations)).toThrow(
      'Strict v2 settlement unavailable; reservation retained',
    );
  });
});

describe('resume after a release', () => {
  const approval = (previewToken: string) => ({
    version: 2 as const,
    rootId: 'root',
    requestId: 'request',
    previewToken,
    approvedCapUsd: 2,
    confirmCost: true as const,
    acknowledgeUncertainCharges: true as const,
  });
  const token = () =>
    previewStrictV2(
      db,
      'root',
      admission.compatibility,
      admission.validate,
      readStrictV2AdmissionBudget,
      admission.generations,
      admission.validateGenerations,
    ).previewToken;
  const admit = () =>
    admitExperimentalStrictV2(
      db,
      approval(token()),
      {
        ...admission,
        owner: { processIdentity: 'next', handshakeNonceId: 'next' },
        operationId: 'resume',
      },
      readStrictV2AdmissionBudget,
    ).receipt.decision;

  it.each([false, true])('is refused where it was possible before (released: %s)', (released) => {
    fixture(releaseWorker, 'fixture-clean');
    recoverOrphanedRuns(db, new LaunchRegistry());
    if (released) release();
    expect(admit()).toBe(released ? 'rejected' : 'accepted');
    expect(sumRunningCaps(db)).toBe(released ? 0 : 2);
  });

  it('is refused by the reservation itself, whatever the status says', () => {
    fixture(releaseWorker, 'fixture-clean');
    release();
    const reserve = () =>
      strictV2Write(db, () => reserveStrictV2ResumeCap(db, 'root', 2, 50, true));
    expect(reserve).toThrow('Strict v2 reservation was released');
    db.exec("UPDATE runs SET status = 'running', completed_at = NULL, error_message = NULL");
    expect(reserve).toThrow('Strict v2 reservation was released');
  });

  it('closes an attempt whose worker never started, so it cannot bind later', () => {
    const { db: own, input } = strictV2InitialFixture(path);
    db = own;
    publishAcceptedActorHistory(db, input);
    const claim = claimStrictV2Parent(db, 'root');
    const admitted = admitStrictV2Prespawn(
      db,
      approval(token()),
      { ...admission, parentClaim: claim },
      readStrictV2AdmissionBudget,
    );
    if (admitted.replayed || !admitted.capability) throw new Error('Missing capability');
    pretendDead();
    expect(() => release()).toThrow(/noted/);
    const later = Date.now() + 6 * MINUTE;
    // The parent still holds its claim, so it may yet start the worker.
    expect(() => release(later)).toThrow(/Another process is working on run root/);
    claim.release();
    // An attempt without a worker has no owner: a recorded one is damage, which is explained.
    const setOwner = db.prepare("UPDATE runs SET owner_pid = ? WHERE id = 'root'");
    setOwner.run(2147483639);
    expect(() => release(later)).toThrow(/incomplete or inconsistent/);
    setOwner.run(null);
    release(later);
    vi.restoreAllMocks();
    expect(
      db.prepare('SELECT state FROM strict_v2_attempts ORDER BY generation').pluck().all(),
    ).toEqual(['drained', 'abandoned']);
    expect(spend()).toBe(2);
    const execution = claimStrictV2Execution(db, 'root');
    expect(() =>
      bindStrictV2Prespawn(
        db,
        {
          rootId: 'root',
          generation: 2,
          capability: admitted.capability!,
          processIdentity: 'late',
        },
        execution,
      ),
    ).toThrow(/unbound attempt unavailable/);
    execution.release();
    expect(eraseCase(db, 'case')).toBe('erased');
  });
});
