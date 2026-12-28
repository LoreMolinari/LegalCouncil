/**
 * A real supervised launch whose worker is killed during a call, then released. Everything that
 * reads the run afterwards, and everything the reservation blocked, must work.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { closeDb, openDb } from '../../src/db/connection.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { deleteCaseRecord } from '../../src/services/cases.js';
import { reopenCaseDossier } from '../../src/services/dossier.js';
import { generateInsights } from '../../src/services/insights.js';
import { LaunchRegistry } from '../../src/services/launch-registry.js';
import { exportRun } from '../../src/services/run-export.js';
import {
  compareRuns,
  getRunResults,
  getRunView,
  listCaseRuns,
  listRunTranscript,
} from '../../src/services/run-reads.js';
import { recoverOrphanedRuns, retainedReservations } from '../../src/services/run-recovery.js';
import { previewResume } from '../../src/services/run-resume.js';
import { releaseRun } from '../../src/services/run-release.js';
import { setConfigValue } from '../../src/services/settings.js';

const resolve = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const viteNode = resolve('../../node_modules/vite-node/vite-node.mjs');
const script = resolve('./strict-v2-production-child-crash-process.ts');

const directory = mkdtempSync(join(tmpdir(), 'run-release-production-'));
const path = join(directory, 'history.sqlite');
const processes: ChildProcess[] = [];

afterEach(async () => {
  for (const child of processes) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  }
  closeDb();
  rmSync(directory, { recursive: true, force: true });
});

function start(args: string[], gate?: string): { closed: Promise<unknown>; text: () => string } {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: directory };
  for (const key of Object.keys(env)) if (/^LC_(CONFIG|MOCK)_/.test(key)) delete env[key];
  if (gate) env.LC_MOCK_TEST_GATE = gate;
  const child = spawn(process.execPath, [viteNode, script, path, ...args], { env });
  processes.push(child);
  let text = '';
  child.stdout.on('data', (chunk) => (text += String(chunk)));
  return { closed: once(child, 'close'), text: () => text };
}

/** Wait for the second call of the run to be open, then kill its worker. */
async function killWorkerDuringCall(db: Database.Database, runId: string): Promise<void> {
  const phases = db
    .prepare('SELECT phase FROM strict_v2_call_receipts WHERE root_id = ? ORDER BY rowid')
    .pluck();
  await expect
    .poll(() => phases.all(runId), { timeout: 20_000 })
    .toEqual(['dispatch', 'success', 'dispatch']);
  const pid = db
    .prepare('SELECT worker_pid FROM strict_v2_attempts WHERE root_id = ?')
    .pluck()
    .get(runId) as number;
  process.kill(pid, 'SIGKILL');
}

it('frees the budget and the case, and keeps the run readable', async () => {
  const seed = start(['seed']);
  await seed.closed;
  const { first, second } = JSON.parse(seed.text()) as { first: string; second: string };
  const owner = start(['launch', first], join(directory, 'unreleased'));
  const db = openDb({ path });
  await killWorkerDuringCall(db, first);
  await owner.closed;

  const registry = new LaunchRegistry();
  recoverOrphanedRuns(db, registry);
  expect(retainedReservations(db, registry)).toEqual([{ run_id: first, cost_cap_usd: 1 }]);
  expect(() => reopenCaseDossier(db, 'case')).toThrow();
  expect(() => setConfigValue(db, 'global_budget_usd', '0.5')).toThrow();
  expect(() => releaseRun(db, first, registry)).toThrow(/Wait 5 minutes/);

  releaseRun(db, first, registry, Date.now() + 6 * 60_000);

  expect(retainedReservations(db, registry)).toEqual([]);
  expect(recoverOrphanedRuns(db, registry)).toBe(0);
  expect(sumRunningCaps(db)).toBe(0);
  setConfigValue(db, 'global_budget_usd', '0.5');
  setConfigValue(db, 'global_budget_usd', '1');

  // Every reader shows the full cap as spent and still has the recorded act.
  const view = getRunView(db, first, registry);
  expect(view).toMatchObject({ status: 'errored', spend_usd: 1, cost_cap_usd: 1 });
  expect(listCaseRuns(db, 'case', registry).find((run) => run.id === first)?.spend_usd).toBe(1);
  expect(getRunResults(db, first, registry)).toMatchObject({
    total_spend_usd: 1,
    transcript_count: 1,
  });
  expect(listRunTranscript(db, first, 10, 0)).toHaveLength(1);
  const json = await exportRun(db, first, 'json', registry);
  expect(JSON.parse(json.content)).toMatchObject({ total_spend_usd: 1, run: { spend_usd: 1 } });
  for (const format of ['ndjson', 'md', 'txt'] as const)
    expect((await exportRun(db, first, format, registry)).content).toContain(first);
  const pdf = await exportRun(db, first, 'pdf', registry, 'en');
  expect(pdf.content.subarray(0, 5).toString()).toBe('%PDF-');
  expect(previewResume(db, first).eligible).toBe(false);

  // The freed budget admits the next run, and the released one cannot be launched again.
  const next = start(['launch', second]);
  await next.closed;
  expect(next.text()).toContain('completed\n');
  const again = start(['launch', first]);
  await again.closed;
  expect(again.text()).toMatch(/rejected .*only pending runs can be launched/);
  const compared = compareRuns(db, first, second, registry);
  expect([compared.left.total_spend_usd, compared.right.total_spend_usd]).toEqual([1, 0]);

  // Insights read completed runs only, so the released run and its charge stay out of them.
  expect(generateInsights(db, 'case').run_ids).toEqual([second]);

  expect(reopenCaseDossier(db, 'case').finalized).toBe(false);
  await deleteCaseRecord(db, 'case', registry);
  expect(db.prepare('SELECT COUNT(*) FROM runs').pluck().get()).toBe(0);
  expect(db.prepare('SELECT COUNT(*) FROM cost_events').pluck().get()).toBe(0);
  expect(db.prepare('SELECT COUNT(*) FROM strict_v2_journal').pluck().get()).toBe(0);
}, 90_000);
