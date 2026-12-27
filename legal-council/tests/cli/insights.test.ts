// `lc insights show|export` (src/cli/insights.ts) read and regenerate through the shared service, so
// the CLI prints the same structured insights the API returns, and an unparseable row reads as absent.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Command } from 'commander';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { registerInsightsCommands } from '../../src/cli/insights.js';
import { renderStoredItems } from '../../src/cli/render.js';
import { getInsightView } from '../../src/services/workspace.js';
import { createInsight, updateInsight } from '../../src/db/insights.js';
import { analyzeCaseInsights as analyze } from '../../src/services/insights.js';
import { openInsightsDb, seedCase, seedRun, ruling, CASE_ID } from '../core/insights/fixtures.js';

const connection = vi.hoisted(() => ({ db: undefined as unknown }));

vi.mock('../../src/db/connection.js', () => ({
  openDb: () => connection.db,
  closeDb: () => undefined,
}));

class ExitCalled extends Error {
  constructor(readonly code: number | undefined) {
    super(`process.exit(${String(code)})`);
  }
}

let db: Database.Database;
let out: string[];
let err: string[];

beforeEach(() => {
  db = openInsightsDb();
  connection.db = db;
  seedCase(db);
  seedRun(db, CASE_ID, {
    id: 'run-001',
    subRuns: [
      {
        id: 'run-001-1',
        normalized: 'favourable',
        ruling: ruling(
          'Pagamento non ricevuto.',
          'Art. 1218 c.c. inadempimento provato.',
          'Il Tribunale accoglie la domanda e condanna Beta Esempio al risarcimento.',
        ),
      },
      {
        id: 'run-001-2',
        normalized: 'partial',
        ruling: ruling(
          'Dati parziali.',
          'Art. 2697 c.c. prova documentale.',
          "Il Tribunale dispone un'istruzione integrativa.",
        ),
      },
    ],
  });
  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    err.push(args.map(String).join(' '));
  });
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    out.push(String(chunk));
    return true;
  });
  vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null) => {
    throw new ExitCalled(code === null || code === undefined ? undefined : Number(code));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function lc(...args: string[]): Promise<void> {
  const program = new Command();
  program.option('--ndjson', 'NDJSON output', false).exitOverride();
  registerInsightsCommands(program);
  await program.parseAsync(['node', 'lc', ...args]);
}

function printedJson(): Record<string, unknown> {
  const start = out.findIndex((line) => line.startsWith('{'));
  return JSON.parse(out[start]) as Record<string, unknown>;
}

function templateResult() {
  return analyze(db, CASE_ID).result;
}

describe('insights show --regenerate', () => {
  it('prints the same structured values after regenerating twice', async () => {
    await lc('insights', 'show', CASE_ID, '--regenerate');
    out = [];
    await lc('insights', 'show', CASE_ID, '--regenerate', '--json');
    const printed = printedJson();
    const result = templateResult();
    expect(result.actionablePoints.length).toBeGreaterThan(0);
    expect(printed.run_ids).toEqual(['run-001']);
    expect(printed.strengths).toEqual(result.strengths);
    expect(printed.weaknesses).toEqual(result.weaknesses);
    expect(printed.actionable_points).toEqual(result.actionablePoints);
    expect(printed.actionable_points).toEqual(getInsightView(db, CASE_ID)!.actionable_points);
  });

  it('prints the actionable points in the human format after a regeneration', async () => {
    await lc('insights', 'show', CASE_ID, '--regenerate');
    await lc('insights', 'show', CASE_ID, '--regenerate');
    const text = out.join('\n');
    const first = templateResult().actionablePoints[0];
    expect(text).toContain('Insights regenerated for case case-alfa (1 completed runs)');
    expect(text).toContain('ACTIONABLE POINTS:');
    expect(text).toContain(`1. ${first.title}`);
    expect(text).not.toContain('[object Object]');
  });

  it('reports the service precondition and exits 1 when no run is completed', async () => {
    db.prepare("UPDATE runs SET status = 'stopped'").run();
    await expect(lc('insights', 'show', CASE_ID, '--regenerate')).rejects.toBeInstanceOf(
      ExitCalled,
    );
    expect(err.join('\n')).toMatch(/no completed simulation runs/);
  });

  it('emits the insights_shown NDJSON event with the run count', async () => {
    await lc('--ndjson', 'insights', 'show', CASE_ID, '--regenerate');
    const event = out
      .map((line) => line.trim())
      .filter((line) => line.includes('"insights_shown"'));
    expect(JSON.parse(event[0])).toMatchObject({
      type: 'insights_shown',
      payload: { case_id: CASE_ID, run_count: 1 },
    });
  });
});

describe('insights show', () => {
  it('reads an unparseable stored row as absent', async () => {
    updateInsight(db, CASE_ID, {
      strengths: '[object Object]',
      weaknesses: '[]',
      actionable_points: '[]',
    });
    await lc('insights', 'show', CASE_ID);
    expect(out.join('\n')).toContain('No insights available');
  });

  it('prints a row an earlier version double-encoded as structured data', async () => {
    const points = [{ id: 'a1', title: 'Depositare la memoria' }];
    createInsight(db, {
      id: 'ins-legacy',
      case_id: CASE_ID,
      run_ids: ['run-001'],
      strengths: '[]',
      weaknesses: '[]',
      actionable_points: JSON.stringify(JSON.stringify(points)),
    });
    await lc('insights', 'show', CASE_ID, '--json');
    expect(printedJson().actionable_points).toEqual(points);
    out = [];
    await lc('insights', 'show', CASE_ID);
    expect(out.join('\n')).toContain('1. Depositare la memoria');
  });

  it('reports an unknown case and exits 1', async () => {
    await expect(lc('insights', 'show', 'no-such-case')).rejects.toBeInstanceOf(ExitCalled);
    expect(err.join('\n')).toContain('Case not found: no-such-case');
  });
});

describe('insights export', () => {
  it('exports the structured insights as JSON and as markdown', async () => {
    await lc('insights', 'show', CASE_ID, '--regenerate');
    out = [];
    await lc('insights', 'export', CASE_ID, 'json');
    expect(printedJson().actionable_points).toEqual(templateResult().actionablePoints);
    out = [];
    await lc('insights', 'export', CASE_ID, 'md');
    const markdown = out.join('\n');
    expect(markdown).toContain('**Runs:** 1');
    expect(markdown).toContain(`## Strengths\n\n${templateResult().strengths[0].title}`);
  });

  it('refuses to export an unparseable stored row', async () => {
    updateInsight(db, CASE_ID, {
      strengths: '[]',
      weaknesses: '[]',
      actionable_points: 'not json',
    });
    await expect(lc('insights', 'export', CASE_ID, 'json')).rejects.toBeInstanceOf(ExitCalled);
    expect(err.join('\n')).toContain(`No insights found for case ${CASE_ID}.`);
  });

  it('writes an export file readable only by the user, also over an existing file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-insights-export-'));
    const savedUmask = process.umask(0o022);
    try {
      await lc('insights', 'show', CASE_ID, '--regenerate');
      const fresh = join(dir, 'fresh.md');
      const existing = join(dir, 'existing.md');
      writeFileSync(existing, 'old');
      chmodSync(existing, 0o644);
      for (const path of [fresh, existing]) {
        await lc('insights', 'export', CASE_ID, 'md', '--output', path);
        expect(statSync(path).mode & 0o777, path).toBe(0o600);
        expect(readFileSync(path, 'utf8')).toContain('## Strengths');
      }
    } finally {
      process.umask(savedUmask);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to export through a symlink and leaves its target alone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-insights-export-'));
    try {
      await lc('insights', 'show', CASE_ID, '--regenerate');
      const target = join(dir, 'victim.md');
      const link = join(dir, 'link.md');
      writeFileSync(target, 'victim content');
      symlinkSync(target, link);
      await expect(
        lc('insights', 'export', CASE_ID, 'md', '--output', link),
      ).rejects.toBeInstanceOf(ExitCalled);
      expect(readFileSync(target, 'utf8')).toBe('victim content');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('renderStoredItems', () => {
  it('prints titled items as title and description, and other values as text', () => {
    expect(renderStoredItems([{ title: 'T', description: 'D' }, 'x'])).toBe('T\nD\n\nx');
    expect(renderStoredItems('testo')).toBe('testo');
    expect(renderStoredItems({ a: 1 })).toBe('{"a":1}');
  });
});
