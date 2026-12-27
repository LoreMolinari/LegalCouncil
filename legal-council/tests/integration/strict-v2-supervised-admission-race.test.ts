import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { setAppState } from '../../src/db/app-state.js';
import { sumRunningCaps } from '../../src/db/running-caps.js';
import { canonicalJson } from '../../src/db/strict-v2-canonical.js';
import { createMachineState } from '../../src/engine/state-machine.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { previewResume } from '../../src/services/run-resume.js';
import { findProcedure } from '../../src/services/run-setup.js';
import { challengeStrictV2Child } from '../../src/services/strict-v2-handshake.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const viteNode = fileURLToPath(
  new URL('../../node_modules/vite-node/vite-node.mjs', import.meta.url),
);
const bootstrapWorker = fileURLToPath(
  new URL('../services/strict-v2-bootstrap-child-worker.ts', import.meta.url),
);
const contenderWorker = fileURLToPath(
  new URL('./strict-v2-supervised-admission-race-worker.ts', import.meta.url),
);

async function waitForFiles(paths: string[], children: ChildProcess[]) {
  const deadline = Date.now() + 15000;
  while (!paths.every(existsSync)) {
    if (children.some((child) => child.exitCode !== null || child.signalCode !== null))
      throw new Error('A contender exited before reaching the preview barrier');
    if (Date.now() >= deadline) throw new Error('Contender preview barrier timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('supervised experimental mock admission race', () => {
  it('admits at most one of two simultaneous request IDs and executes only its generation', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lc-supervised-admission-race-'));
    const path = join(directory, 'history.db');
    const preparedPath = join(directory, 'prepared.json');
    const startPath = join(directory, 'start');
    const tokenPath = join(directory, 'token');
    const readyPaths = [join(directory, 'ready-first'), join(directory, 'ready-second')];
    const children: ChildProcess[] = [];
    const { db, input } = strictV2InitialFixture(path);
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: directory };
    for (const key of Object.keys(env))
      if (
        key.startsWith('LC_CONFIG_') ||
        key.startsWith('LC_MOCK_') ||
        /^(OPENAI|ANTHROPIC|LITELLM|GEMINI|MISTRAL)_/.test(key)
      )
        delete env[key];
    try {
      const snapshot = structuredClone(input.snapshot);
      const root = snapshot.run.root;
      const procedure = findProcedure('civil_ordinary');
      root.procedure_id = procedure.id;
      root.procedure_version = procedure.version;
      snapshot.run.procedure = procedure;
      snapshot.run.children[0] = { ...root, id: 'root-1' };
      snapshot.run.provider = {
        ...snapshot.run.provider,
        provider: 'mock',
        model: 'mock',
        baseUrl: '',
        credentialScope: '',
      };
      snapshot.pricing.inputUsdPerMillion = 0;
      snapshot.pricing.outputUsdPerMillion = 0;
      snapshot.run.pricing = { ...snapshot.pricing };
      const machine = createMachineState(procedure, root.profile, root.axes);
      machine.status = 'running';
      const checkpoints = [
        {
          version: 1,
          childId: 'root-1',
          revision: 1,
          machine: save(machine, 0),
          openTurn: null,
          terminal: null,
        },
      ];
      db.exec("DELETE FROM runs WHERE id IN ('child', 'root')");
      db.prepare(
        `INSERT INTO runs (id, case_id, procedure_id, procedure_version, n_runs, axes_json,
          profile_json, cost_estimate_usd, cost_cap_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        root.case_id,
        snapshot.run.dossier.facts,
        snapshot.run.dossier.issues,
        snapshot.run.dossier.timeline,
      );
      setAppState(db, 'config.global_budget_usd', '2');
      setAppState(db, 'config.default_provider', 'mock');
      writeFileSync(preparedPath, JSON.stringify({ snapshot, checkpoints }));

      const initial = spawn(
        process.execPath,
        [viteNode, bootstrapWorker, path, preparedPath, 'execute', '1'],
        { env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
      );
      children.push(initial);
      const initialExit = once(initial, 'exit');
      await challengeStrictV2Child(initial, { rootId: 'root', generation: 1 });
      expect(await initialExit).toEqual([0, null]);
      const before = db
        .prepare(
          "SELECT child_id, turn_ordinal, actor_index, call_id FROM strict_v2_call_receipts WHERE phase = 'success' ORDER BY rowid",
        )
        .all();
      expect(before.length).toBeGreaterThan(0);
      expect(sumRunningCaps(db)).toBe(2);
      expect(previewResume(db, 'root').eligible).toBe(false);

      const outputs: string[] = ['', ''];
      const errors: string[] = ['', ''];
      const contenders = readyPaths.map((readyPath, index) => {
        const child = spawn(
          process.execPath,
          [
            viteNode,
            contenderWorker,
            path,
            startPath,
            readyPath,
            tokenPath,
            `request-${index + 1}`,
          ],
          { env, stdio: ['ignore', 'pipe', 'pipe'] },
        );
        children.push(child);
        child.stdout.on('data', (chunk: Buffer) => (outputs[index] += chunk.toString()));
        child.stderr.on('data', (chunk: Buffer) => (errors[index] += chunk.toString()));
        return { child, exit: once(child, 'exit') };
      });
      await waitForFiles(
        readyPaths,
        contenders.map(({ child }) => child),
      );
      const ready = readyPaths.map((readyPath) => JSON.parse(readFileSync(readyPath, 'utf8')));
      expect(new Set(ready.map((entry) => entry.pid)).size).toBe(2);
      expect(ready[0].token).toBe(ready[1].token);
      writeFileSync(tokenPath, ready[0].token);
      writeFileSync(startPath, 'go');
      const exits = await Promise.all(contenders.map(({ exit }) => exit));
      exits.forEach((exit, index) => expect(exit, errors[index]).toEqual([0, null]));
      const results = outputs.map((output) =>
        output
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line)),
      );
      const starts = results.map((lines) => lines[0]);
      expect(
        starts.filter((result) => result.status === 'started'),
        JSON.stringify(results),
      ).toHaveLength(1);
      expect(starts.filter((result) => result.status !== 'started')).toHaveLength(1);
      const winner = starts.find((result) => result.status === 'started');
      expect(winner).toMatchObject({ generation: 2 });
      expect(results.find((lines) => lines[0].status === 'started')?.[1]).toMatchObject({
        done: { status: 'reservation_retained', reason: 'child_exited' },
      });

      expect(
        db
          .prepare('SELECT request_id, decision, code, generation FROM strict_v2_resume_decisions')
          .all(),
      ).toEqual([
        { request_id: winner.requestId, decision: 'accepted', code: 'accepted', generation: 2 },
      ]);
      expect(
        db.prepare('SELECT generation, state FROM strict_v2_attempts ORDER BY generation').all(),
      ).toEqual([
        { generation: 1, state: 'drained' },
        { generation: 2, state: 'drained' },
      ]);
      expect(
        db
          .prepare("SELECT count(*) FROM strict_v2_journal WHERE operation_type = 'resume'")
          .pluck()
          .get(),
      ).toBe(1);
      expect(
        db
          .prepare("SELECT count(*) FROM strict_v2_operation_receipts WHERE kind = 'resume'")
          .pluck()
          .get(),
      ).toBe(1);
      const after = db
        .prepare(
          "SELECT child_id, turn_ordinal, actor_index, call_id FROM strict_v2_call_receipts WHERE phase = 'success' ORDER BY rowid",
        )
        .all();
      expect(after.slice(0, before.length)).toEqual(before);
      expect(after.length).toBeGreaterThan(before.length);
      expect(new Set(after.map((row) => JSON.stringify(row))).size).toBe(after.length);
      expect(
        db.prepare('SELECT generation, phase FROM strict_v2_call_receipts ORDER BY rowid').all(),
      ).toEqual(
        expect.arrayContaining([
          { generation: 1, phase: 'success' },
          { generation: 2, phase: 'dispatch' },
          { generation: 2, phase: 'success' },
        ]),
      );
      expect(db.prepare('SELECT count(*) FROM run_outcomes').pluck().get()).toBe(1);
      expect(db.prepare("SELECT status, cost_cap_usd FROM runs WHERE id = 'root'").get()).toEqual({
        status: 'running',
        cost_cap_usd: 2,
      });
      expect(sumRunningCaps(db)).toBe(2);
      expect(previewResume(db, 'root').eligible).toBe(false);
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      await Promise.all(
        children.map(async (child) => {
          if (child.exitCode === null && child.signalCode === null) {
            const exited = once(child, 'exit');
            child.kill('SIGKILL');
            await exited;
          }
        }),
      );
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 45000);
});
