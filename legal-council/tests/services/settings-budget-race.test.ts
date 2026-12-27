import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { buildSync } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';
import { readConfig, setConfigValue } from '../../src/services/settings.js';

function startWorker(script: string, path: string, action: string, ready: string, start: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_PATH: resolve('node_modules') };
  if (action === 'launch') env.LC_CONFIG_GLOBAL_BUDGET_USD = '10000';
  else delete env.LC_CONFIG_GLOBAL_BUDGET_USD;
  const child = spawn(process.execPath, [script, path, action, ready, start], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const result = new Promise<{ code: number | null; stderr: string }>((resolveResult, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolveResult({ code, stderr }));
  });
  return { child, result };
}

async function waitReady(path: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 10000;
  while (!existsSync(path)) {
    if (child.exitCode !== null || child.signalCode !== null || Date.now() > deadline)
      throw new Error('budget worker did not reach barrier');
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
}

describe('global budget write races', () => {
  it.each(['lower', 'reset'])(
    'serializes %s against a reservation even with a larger process override',
    async (action) => {
      const directory = mkdtempSync(join(tmpdir(), 'settings-budget-'));
      const path = join(directory, 'test.sqlite');
      const { db } = strictV2InitialFixture(path);
      const workers: ReturnType<typeof startWorker>[] = [];
      let reopened: Database.Database | undefined;
      try {
        db.prepare("UPDATE runs SET status = 'pending' WHERE id = 'root'").run();
        setConfigValue(db, 'global_budget_usd', '100');
        setConfigValue(db, 'cost_cap_multiplier', '2');
        db.close();
        const script = join(directory, 'worker.cjs');
        buildSync({
          entryPoints: [resolve('tests/services/settings-budget-worker.mjs')],
          bundle: true,
          platform: 'node',
          format: 'cjs',
          packages: 'external',
          outfile: script,
        });
        const start = join(directory, 'start');
        const ready = [join(directory, 'ready-1'), join(directory, 'ready-2')];
        workers.push(
          startWorker(script, path, action, ready[0], start),
          startWorker(script, path, 'launch', ready[1], start),
        );
        await Promise.all(workers.map((worker, index) => waitReady(ready[index], worker.child)));
        writeFileSync(start, 'go');
        const results = await Promise.all(workers.map((worker) => worker.result));
        expect(results.map((result) => result.code).sort()).toEqual([0, 1]);
        reopened = new Database(path);
        const run = reopened.prepare("SELECT status FROM runs WHERE id = 'root'").get() as {
          status: string;
        };
        if (run.status === 'running') {
          expect(results[0].stderr).toContain('cannot be lower');
          expect(readConfig(reopened).global_budget_usd.value).toBe('100');
          expect(readConfig(reopened).cost_cap_multiplier.value).toBe('2');
        } else {
          expect(results[1].stderr).toContain('budget exceeded');
          expect(readConfig(reopened).global_budget_usd.value).toBe('50');
        }
        expect(reopened.pragma('integrity_check', { simple: true })).toBe('ok');
      } finally {
        for (const worker of workers) if (worker.child.exitCode === null) worker.child.kill();
        reopened?.close();
        if (db.open) db.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});
