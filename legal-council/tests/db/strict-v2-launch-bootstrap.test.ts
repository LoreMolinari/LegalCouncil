import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { buildSync } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { strictV2InitialFixture } from './strict-v2-accepted-fixture.js';
import { GlobalBudgetExceeded } from '../../src/db/global-budget-check.js';
import { bootstrapStrictV2Launch } from '../../src/db/strict-v2-launch-bootstrap.js';
import { bootstrapValidatedStrictV2Launch } from '../../src/services/strict-v2-bootstrap.js';
import { canonicalJson } from '../../src/db/strict-v2-canonical.js';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';

function fixture(path = ':memory:') {
  const { db, input: original } = strictV2InitialFixture(path);
  const snapshot = structuredClone(original.snapshot);
  const root = snapshot.run.root;
  snapshot.run.children[0] = { ...root, id: 'root-1' };
  const machine = createMachineState(snapshot.run.procedure, root.profile, root.axes);
  machine.status = 'running';
  const checkpoints = [
    {
      version: 1 as const,
      childId: 'root-1',
      revision: 1,
      machine: save(machine, 0),
      openTurn: null,
      terminal: null,
    },
  ];
  db.exec("DELETE FROM runs WHERE id = 'child'; DELETE FROM runs WHERE id = 'root'");
  db.prepare(
    `INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs, axes_json,
       profile_json, cost_estimate_usd, cost_cap_usd)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    root.id,
    root.case_id,
    root.procedure_id,
    String(root.procedure_version),
    root.n_runs,
    canonicalJson(root.axes),
    canonicalJson(root.profile),
    root.cost_estimate_usd,
    root.cost_cap_usd,
  );
  db.prepare(
    'INSERT INTO dossier (id, case_id, facts, issues, timeline, finalized) VALUES (?, ?, ?, ?, ?, 1)',
  ).run(
    snapshot.run.dossier.id,
    snapshot.run.dossier.case_id,
    snapshot.run.dossier.facts,
    snapshot.run.dossier.issues,
    snapshot.run.dossier.timeline,
  );
  return {
    db,
    input: {
      snapshot,
      checkpoints,
      owner: { pid: process.pid, processIdentity: 'identity', handshakeId: 'nonce' },
    },
  };
}

const budget = (): number => 2;

function counts(db: Database.Database): number[] {
  return [
    'strict_v2_roots',
    'strict_v2_attempts',
    'strict_v2_checkpoints',
    'strict_v2_journal',
    'strict_v2_operation_receipts',
  ].map((table) => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number);
}

function unchanged(db: Database.Database): void {
  expect(db.prepare("SELECT status FROM runs WHERE id = 'root'").pluck().get()).toBe('pending');
  expect(db.prepare("SELECT count(*) FROM runs WHERE parent_run_id = 'root'").pluck().get()).toBe(
    0,
  );
  expect(counts(db)).toEqual([0, 0, 0, 0, 0]);
}

interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

function startWorker(
  script: string,
  args: string[],
): {
  child: ChildProcess;
  result: Promise<ProcessResult>;
} {
  const child = spawn(process.execPath, [script, ...args], {
    env: { ...process.env, NODE_PATH: resolve('node_modules') },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr!.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const result = new Promise<ProcessResult>((resolveResult, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolveResult({ code, signal, stderr }));
  });
  return { child, result };
}

async function waitReady(path: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 8000;
  while (!existsSync(path)) {
    if (child.exitCode !== null || child.signalCode !== null || Date.now() > deadline)
      throw new Error(`worker did not reach barrier (exit ${child.exitCode})`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
}

describe('isolated strict v2 launch bootstrap', () => {
  it('bootstraps an offline mock snapshot with zero pricing', () => {
    const { db, input } = fixture();
    try {
      Object.assign(input.snapshot.run.provider, {
        provider: 'mock',
        baseUrl: '',
        credentialScope: '',
        model: 'mock',
        extraBody: {},
      });
      input.snapshot.pricing.inputUsdPerMillion = 0;
      input.snapshot.pricing.outputUsdPerMillion = 0;
      input.snapshot.run.pricing = { ...input.snapshot.pricing };
      bootstrapValidatedStrictV2Launch(db, input, budget);
      expect(counts(db)).toEqual([1, 1, 1, 1, 1]);
    } finally {
      db.close();
    }
  });

  it('commits reservation, children and initial evidence together and refuses a duplicate', () => {
    const { db, input } = fixture();
    try {
      bootstrapStrictV2Launch(db, input, budget, (view) => {
        expect(view.mode).toBe('initial');
        expect(Object.isFrozen(view.view.snapshot)).toBe(true);
        return true;
      });
      expect(counts(db)).toEqual([1, 1, 1, 1, 1]);
      expect(
        db.prepare("SELECT status, owner_pid, cost_cap_usd FROM runs WHERE id = 'root'").get(),
      ).toEqual({ status: 'running', owner_pid: process.pid, cost_cap_usd: 2 });
      expect(db.prepare("SELECT status FROM runs WHERE id = 'root-1'").pluck().get()).toBe(
        'running',
      );
      expect(() => bootstrapStrictV2Launch(db, input, budget, () => true)).toThrow();
      expect(counts(db)).toEqual([1, 1, 1, 1, 1]);
    } finally {
      db.close();
    }
  });

  it.each([0, -1, 99_999_999])(
    'replaces an out-of-range stored cap %d only while the row still holds it',
    (stored) => {
      const { db, input } = fixture();
      try {
        const replacing = { ...input, expectedStoredCapUsd: stored };
        const setCap = db.prepare("UPDATE runs SET cost_cap_usd = ? WHERE id = 'root'");
        setCap.run(stored + 1);
        expect(() => bootstrapStrictV2Launch(db, replacing, budget, () => true)).toThrow(
          'Pending run setup changed',
        );
        unchanged(db);
        setCap.run(stored);
        bootstrapStrictV2Launch(db, replacing, budget, () => true);
        expect(db.prepare("SELECT status, cost_cap_usd FROM runs WHERE id = 'root'").get()).toEqual(
          { status: 'running', cost_cap_usd: 2 },
        );
      } finally {
        db.close();
      }
    },
  );

  it('requires machine-derived checkpoints through the concrete bootstrap boundary', () => {
    const { db, input } = fixture();
    try {
      const invalid = structuredClone(input);
      invalid.checkpoints[0].machine.position.turnIndex = 1;
      expect(() => bootstrapValidatedStrictV2Launch(db, invalid, budget)).toThrow();
      unchanged(db);
      const negativeZero = structuredClone(input);
      negativeZero.checkpoints[0].machine.position.phaseIndex = -0;
      expect(() => bootstrapValidatedStrictV2Launch(db, negativeZero, budget)).toThrow();
      unchanged(db);
      bootstrapValidatedStrictV2Launch(db, input, budget);
      expect(counts(db)).toEqual([1, 1, 1, 1, 1]);
    } finally {
      db.close();
    }
  });

  it('rejects changed input before reservation even if the budget reader could repair it', () => {
    const { db, input } = fixture();
    try {
      const original = structuredClone(input.snapshot);
      input.snapshot.run.procedure.phases[0].turns[0].when = 'unsupported';
      expect(() =>
        bootstrapValidatedStrictV2Launch(db, input, () => {
          Object.assign(input.snapshot, original);
          return 2;
        }),
      ).toThrow();
      unchanged(db);
    } finally {
      db.close();
    }
  });

  it('rechecks the detached snapshot after the budget reader runs', () => {
    const { db, input } = fixture();
    try {
      bootstrapValidatedStrictV2Launch(db, input, () => {
        input.checkpoints[0].machine.position.turnIndex = 1;
        return 2;
      });
      const stored = db
        .prepare('SELECT checkpoint_bytes FROM strict_v2_checkpoints')
        .pluck()
        .get() as Buffer;
      expect(JSON.parse(stored.toString()).machine.position.turnIndex).toBe(0);
    } finally {
      db.close();
    }
  });

  it('rolls back reservation and all evidence when publication fails', () => {
    const { db, input } = fixture();
    try {
      db.exec(
        "CREATE TRIGGER reject_launch BEFORE INSERT ON strict_v2_journal BEGIN SELECT RAISE(ABORT, 'injected failure'); END",
      );
      expect(() => bootstrapStrictV2Launch(db, input, budget, () => true)).toThrow(
        'injected failure',
      );
      unchanged(db);
    } finally {
      db.close();
    }
  });

  it('rejects over-budget launches, invalid reservations and stale setup', () => {
    const { db, input } = fixture();
    try {
      db.exec(
        "INSERT INTO runs (id, case_id, status, cost_cap_usd) VALUES ('other', 'case', 'running', 1)",
      );
      expect(() => bootstrapStrictV2Launch(db, input, budget, () => true)).toThrow(
        GlobalBudgetExceeded,
      );
      unchanged(db);
      for (const invalid of [Number.NaN, 0, -1, Infinity]) {
        expect(() =>
          bootstrapStrictV2Launch(
            db,
            input,
            () => invalid,
            () => true,
          ),
        ).toThrow(/^Invalid global budget$/);
        unchanged(db);
      }
      db.exec("UPDATE runs SET cost_cap_usd = -1 WHERE id = 'other'");
      expect(() => bootstrapStrictV2Launch(db, input, budget, () => true)).toThrow(
        'Invalid running root reservation',
      );
      unchanged(db);
      db.exec(
        "UPDATE runs SET status = 'pending' WHERE id = 'other'; UPDATE dossier SET facts = 'changed'",
      );
      expect(() => bootstrapStrictV2Launch(db, input, budget, () => true)).toThrow(
        'dossier changed',
      );
      unchanged(db);
    } finally {
      db.close();
    }
  });

  it('fails closed for validator refusal, wrong owner, or nested writes', () => {
    const { db, input } = fixture();
    try {
      expect(() =>
        bootstrapStrictV2Launch(db, input, budget, () => {
          throw new Error('refused');
        }),
      ).toThrow('refused');
      unchanged(db);
      expect(() =>
        bootstrapStrictV2Launch(
          db,
          { ...input, owner: { ...input.owner, pid: -1 } },
          budget,
          () => true,
        ),
      ).toThrow();
      unchanged(db);
      db.transaction(() => {
        expect(() => bootstrapStrictV2Launch(db, input, budget, () => true)).toThrow('cannot nest');
      })();
      unchanged(db);
    } finally {
      db.close();
    }
  });

  it('rejects missing or replaced schema protections', () => {
    for (const mutation of [
      'DROP TRIGGER strict_v2_journal_no_update',
      'DROP INDEX strict_v2_one_live_attempt',
      `DROP TRIGGER strict_v2_journal_no_delete;
       CREATE TRIGGER strict_v2_journal_no_delete BEFORE DELETE ON strict_v2_journal
       BEGIN SELECT 1; END`,
    ]) {
      const { db, input } = fixture();
      try {
        db.exec(mutation);
        expect(() => bootstrapStrictV2Launch(db, input, budget, () => true)).toThrow('schema');
        unchanged(db);
      } finally {
        db.close();
      }
    }
  });

  it('rejects unsafe provider URLs and recognizable secret fields', () => {
    const { db, input } = fixture();
    try {
      for (const url of [
        'https://user:password@example.test/v1',
        'https://example.test/v1?key=token',
        'https://example.test/v1#token',
        'file:///tmp/provider',
        'not a URL',
      ]) {
        const invalid = structuredClone(input);
        invalid.snapshot.run.provider.baseUrl = url;
        expect(() => bootstrapStrictV2Launch(db, invalid, budget, () => true)).toThrow(
          'unsafe provider',
        );
        unchanged(db);
      }
      const invalid = structuredClone(input);
      invalid.snapshot.run.provider.extraBody = { nested: { api_key: 'test-secret' } };
      expect(() => bootstrapStrictV2Launch(db, invalid, budget, () => true)).toThrow(
        'secret fields',
      );
      unchanged(db);
    } finally {
      db.close();
    }
  });

  it('rejects malformed checkpoints and disabled writer protections', () => {
    const { db, input } = fixture();
    try {
      const invalid = structuredClone(input);
      invalid.checkpoints[0].revision = 2;
      expect(() => bootstrapStrictV2Launch(db, invalid, budget, () => true)).toThrow();
      unchanged(db);
      db.pragma('recursive_triggers = OFF');
      expect(() => bootstrapStrictV2Launch(db, input, budget, () => true)).toThrow('requires');
      unchanged(db);
    } finally {
      db.close();
    }
  });

  it('reads the effective budget inside the owned transaction and rejects invalid readings', () => {
    const { db, input } = fixture();
    try {
      expect(() =>
        bootstrapStrictV2Launch(
          db,
          input,
          (connection) => {
            expect(connection.inTransaction).toBe(true);
            return 0;
          },
          () => true,
        ),
      ).toThrow('Invalid global budget');
      unchanged(db);
      expect(() =>
        bootstrapStrictV2Launch(
          db,
          input,
          () => {
            throw new Error('budget unavailable');
          },
          () => true,
        ),
      ).toThrow('budget unavailable');
      unchanged(db);
    } finally {
      db.close();
    }
  });

  it.each(['same', 'different'] as const)(
    'serializes competing %s root reservations across processes',
    async (kind) => {
      const dir = mkdtempSync(join(tmpdir(), 'lc-v2-bootstrap-'));
      const path = join(dir, 'test.db');
      const script = join(dir, 'worker.cjs');
      const ready = join(dir, 'ready');
      const release = join(dir, 'release');
      const started = join(dir, 'started');
      let first: ReturnType<typeof startWorker> | undefined;
      let second: ReturnType<typeof startWorker> | undefined;
      try {
        const { db, input } = fixture(path);
        const other = structuredClone(input);
        other.snapshot.run.root.id = 'other';
        other.snapshot.run.children[0].id = 'other-1';
        other.checkpoints[0].childId = 'other-1';
        db.prepare(
          `INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs, axes_json,
           profile_json, cost_estimate_usd, cost_cap_usd)
           SELECT 'other', case_id, procedure_id, procedure_version, n_runs, axes_json,
           profile_json, cost_estimate_usd, cost_cap_usd FROM runs WHERE id = 'root'`,
        ).run();
        db.close();
        const firstInput = join(dir, 'first.json');
        const secondInput = join(dir, 'second.json');
        writeFileSync(firstInput, JSON.stringify(input));
        writeFileSync(secondInput, JSON.stringify(kind === 'same' ? input : other));
        buildSync({
          stdin: {
            contents: `
              const fs = require('node:fs');
              const Database = require('better-sqlite3');
              const { prepareStrictV2Writer } = require('./src/db/strict-v2-connection.ts');
              const { bootstrapStrictV2Launch } = require('./src/db/strict-v2-launch-bootstrap.ts');
              const [path, inputPath, ready, release, started] = process.argv.slice(2);
              const input = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
              input.owner.pid = process.pid;
              const db = new Database(path, { timeout: 10000 });
              prepareStrictV2Writer(db);
              try {
                if (started !== '-') fs.writeFileSync(started, 'started');
                bootstrapStrictV2Launch(db, input, () => 2, () => {
                  if (ready !== '-') {
                    fs.writeFileSync(ready, 'locked');
                    const deadline = Date.now() + 8000;
                    while (!fs.existsSync(release)) {
                      if (Date.now() > deadline) throw new Error('barrier timed out');
                      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
                    }
                  }
                  return true;
                });
              } catch (error) {
                process.stderr.write(error.message);
                process.exitCode = 1;
              } finally {
                db.close();
              }
            `,
            resolveDir: process.cwd(),
          },
          outfile: script,
          bundle: true,
          platform: 'node',
          format: 'cjs',
          external: ['better-sqlite3'],
          logLevel: 'silent',
        });
        first = startWorker(script, [path, firstInput, ready, release, '-']);
        await waitReady(ready, first.child);
        second = startWorker(script, [path, secondInput, '-', '-', started]);
        await waitReady(started, second.child);
        await new Promise((resolveWait) => setTimeout(resolveWait, 150));
        expect(second.child.exitCode).toBeNull();
        writeFileSync(release, 'go');
        const [one, two] = await Promise.all([first.result, second.result]);
        expect(one.code, one.stderr).toBe(0);
        expect(two.code).toBe(1);
        expect(two.stderr).toContain(
          kind === 'same' ? 'Pending run setup changed' : 'Global budget exceeded',
        );
        const reopened = new Database(path);
        try {
          prepareStrictV2Writer(reopened);
          expect(counts(reopened)).toEqual([1, 1, 1, 1, 1]);
          expect(
            reopened
              .prepare("SELECT id FROM runs WHERE status = 'running' AND parent_run_id IS NULL")
              .pluck()
              .all(),
          ).toEqual(['root']);
          expect(reopened.prepare("SELECT status FROM runs WHERE id = 'other'").pluck().get()).toBe(
            'pending',
          );
        } finally {
          reopened.close();
        }
      } finally {
        first?.child.kill();
        second?.child.kill();
        await Promise.allSettled([first?.result, second?.result]);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
