// Untrusted document text and model output must not reach the terminal as live escape sequences:
// an OSC 52 clipboard write or a cursor move in an uploaded file prints as visible text.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeDb, openDb } from '../../src/db/connection.js';
import { insightShowLines, keyListLines } from '../../src/cli/render.js';
import { escapeMarkdown } from '../../src/services/markdown.js';
import { launchErrorLine, outcomeLine } from '../../src/cli/runs/launch-report.js';
import { creationLines } from '../../src/cli/runs/create-report.js';
import { seedCase, seedRun } from '../core/insights/fixtures.js';
import { createInsight } from '../../src/db/insights.js';
import { makeTempHome, runCli, stripAnsi } from '../helpers/cli-contract.js';

const OSC52 = '\x1b]52;c;ZXZpbA==\x07';
const CURSOR_UP = '\x1b[2A';
const HOSTILE = `Fatti certi.${OSC52}\nRiga due${CURSOR_UP}\tfine \x9b31m e \x7f.`;
const CASE = 'escape-case';
const RUN = 'escape-run';
const OTHER_RUN = 'escape-run-b';

let home: string;

function cli(...args: string[]) {
  return runCli(args, { home });
}

/** No live escape introducer, bell, DEL or C1 control in text meant for the terminal. */
function expectInert(text: string): void {
  expect(text).not.toContain('\x1b');
  expect(text).not.toContain('\x07');
  expect(text).not.toContain('\x7f');
  expect(text).not.toContain('\x9b');
}

beforeAll(async () => {
  home = makeTempHome('lc-escape-');
  const db = openDb({ path: join(home, '.legal-council', 'legal-council.db') });
  seedCase(db, 'escape-runs-case');
  seedRun(db, 'escape-runs-case', {
    id: RUN,
    subRuns: [{ id: `${RUN}-1`, normalized: 'favourable', ruling: HOSTILE }],
  });
  seedRun(db, 'escape-runs-case', {
    id: OTHER_RUN,
    subRuns: [{ id: `${OTHER_RUN}-1`, normalized: 'partial', ruling: HOSTILE }],
  });
  closeDb();

  const document = join(home, 'evidence.txt');
  writeFileSync(document, HOSTILE);
  for (const args of [
    ['config', 'set', 'default_provider', 'mock'],
    ['cases', 'create', 'civil', 'attore', '2024-01-15', '--id', CASE],
    ['cases', 'upload', CASE, document, '--side', 'attore', '--classification', 'claim'],
  ]) {
    const result = await cli(...args);
    expect(result.status, result.stderr).toBe(0);
  }
});

afterAll(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

describe('terminal escape injection', () => {
  it('prints a hostile dossier draft and review as visible text', async () => {
    const draft = await cli('cases', 'draft-dossier', CASE);
    expect(draft.status, draft.stderr).toBe(0);
    expectInert(draft.stdout);
    expect(draft.stdout).toContain('\\u{001b}]52;c;ZXZpbA==\\u{0007}');
    expect(draft.stdout).toContain('Riga due\\u{001b}[2A\tfine');

    const review = await cli('cases', 'review-dossier', CASE);
    expect(review.status, review.stderr).toBe(0);
    expectInert(review.stdout);
    expect(review.stdout).toContain('\\u{001b}[2A');
  });

  it('keeps the dossier JSON document raw JSON', async () => {
    const result = await cli('cases', 'review-dossier', CASE, '--json');
    expect(result.status, result.stderr).toBe(0);
    expectInert(result.stdout);
    expect(JSON.parse(result.stdout).facts).toContain(OSC52);
  });

  it('prints a hostile transcript in results and compare as visible text', async () => {
    const results = await cli('runs', 'results', RUN);
    const compare = await cli('runs', 'compare', RUN, OTHER_RUN);
    for (const result of [results, compare]) {
      expect(result.status, result.stderr).toBe(0);
      // The transcript block itself is coloured; only the CLI's own SGR codes may remain.
      expectInert(stripAnsi(result.stdout));
      expect(result.stdout).toContain('\\u{001b}]52;c;ZXZpbA==\\u{0007}');
    }
  });

  it.each(['md', 'txt'])(
    'escapes a %s export on stdout and writes the file raw',
    async (format) => {
      const stdout = await cli('runs', 'export', RUN, format);
      expect(stdout.status, stdout.stderr).toBe(0);
      expectInert(stdout.stdout);
      // Markdown also escapes the bracket, so the visible text differs between the formats.
      expect(stdout.stdout).toContain(
        format === 'md' ? '\\u{001b}\\[2A\tfine' : '\\u{001b}[2A\tfine',
      );

      const path = join(home, `export.${format}`);
      const written = await cli('runs', 'export', RUN, format, '--output', path);
      expect(written.status, written.stderr).toBe(0);
      expect(readFileSync(path, 'utf8')).toContain(
        format === 'md' ? escapeMarkdown(HOSTILE) : HOSTILE,
      );
    },
  );

  it('keeps a json export on stdout parseable and inert', async () => {
    const result = await cli('runs', 'export', RUN, 'json');
    expect(result.status, result.stderr).toBe(0);
    expectInert(result.stdout);
    expect(JSON.parse(result.stdout).transcript[0].content).toBe(HOSTILE);

    const lines = await cli('runs', 'export', RUN, 'ndjson');
    expect(lines.status, lines.stderr).toBe(0);
    expectInert(lines.stdout);
    expect(JSON.parse(lines.stdout.trim().split('\n')[1]).content).toBe(HOSTILE);
  });

  it('escapes an insights md or txt export on stdout', async () => {
    const db = openDb({ path: join(home, '.legal-council', 'legal-council.db') });
    createInsight(db, {
      id: 'insight-hostile',
      case_id: 'escape-runs-case',
      run_ids: [RUN],
      strengths: JSON.stringify([{ title: `Forza${OSC52}`, description: `Nota${CURSOR_UP}` }]),
      weaknesses: '[]',
      actionable_points: '[]',
    });
    closeDb();
    for (const format of ['md', 'txt']) {
      const result = await cli('insights', 'export', 'escape-runs-case', format);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(
        format === 'md' ? 'Forza\\u{001b}\\]52' : 'Forza\\u{001b}]52',
      );
      expectInert(result.stdout);
    }
  });

  it('prints hostile insights as visible text', () => {
    const lines = insightShowLines(CASE, {
      id: 'insight-1',
      case_id: CASE,
      run_ids: [RUN],
      strengths: [{ title: `Forza${OSC52}`, description: `Nota${CURSOR_UP}` }],
      weaknesses: `Debole${OSC52}`,
      actionable_points: [{ title: `Azione${CURSOR_UP}` }],
      generated_at: '2024-01-15T00:00:00Z',
    });
    const text = lines.join('\n');
    expectInert(text);
    expect(text).toContain('Forza\\u{001b}]52;c;ZXZpbA==\\u{0007}');
    expect(text).toContain('Azione\\u{001b}[2A');
  });

  it('prints a hostile ruling and launch error as visible text', () => {
    const line = outcomeLine({ id: RUN, normalized_outcome: 'favourable', dispositivo: HOSTILE });
    expectInert(line);
    expect(line).toContain('Fatti certi.\\u{001b}]52;c;ZXZpbA==');
    const error = launchErrorLine(`Provider said ${OSC52}`);
    expectInert(error);
    expect(error).toContain('Provider said \\u{001b}]52');
  });

  it('prints a hostile corpus source as visible text in dry-run, build and status', async () => {
    const source = join(home, 'hostile-corpus.json');
    const lawName = `Legge${OSC52}`;
    writeFileSync(source, JSON.stringify({ lawName, articles: [{ number: '1', text: HOSTILE }] }));
    const dryRun = await cli('corpus', 'build', source, '--dry-run');
    const build = await cli('corpus', 'build', source);
    const status = await cli('corpus', 'status');
    for (const result of [dryRun, build, status]) {
      expect(result.status, result.stderr).toBe(0);
      expectInert(result.stdout);
      expect(stripAnsi(result.stdout)).toContain('Legge\\u{001b}]52;c;ZXZpbA==');
    }
    expect(dryRun.stdout).toContain('Fatti certi.\\u{001b}]52');
  });
});

describe('terminal escape injection in errors and summaries', () => {
  it('prints an error that quotes hostile input as visible text', async () => {
    const missingRun = await cli('runs', 'status', `nope${OSC52}`);
    const missingSource = await cli('corpus', 'build', join(home, `missing${CURSOR_UP}.json`));
    for (const result of [missingRun, missingSource]) {
      expect(result.status).toBe(1);
      expectInert(result.stderr);
    }
    expect(missingRun.stderr).toContain('nope\\u{001b}]52;c;ZXZpbA==\\u{0007}');
    expect(missingSource.stderr).toContain('missing\\u{001b}[2A');
  });

  it('prints a hostile model from setup as visible text', async () => {
    const setupHome = makeTempHome('lc-escape-setup-');
    try {
      const result = await runCli(
        ['--yes', 'setup', '--provider', 'mock', '--model', `gpt${CURSOR_UP}\x9b`],
        { home: setupHome },
      );
      const line = result.stdout.split('\n').find((l) => l.includes('Default model set to'));
      expect(line, result.stdout + result.stderr).toBeDefined();
      expectInert(line!);
      expect(line).toContain('gpt\\u{001b}[2A\\u{009b}');
    } finally {
      rmSync(setupHome, { recursive: true, force: true });
    }
  });

  it('prints a hostile key label and priced model as visible text', () => {
    const keys = keyListLines([{ provider: 'openai', label: `work${OSC52}`, created_at: 'now' }]);
    expectInert(keys.join('\n'));
    const created = creationLines(
      {
        id: 'run-1',
        procedure_id: 'civil_ordinary',
        n_runs: 1,
        cost_cap_usd: 5,
        estimate: {
          cost_estimate_usd: 1,
          cost_per_run_usd: 1,
          n_runs: 1,
          breakdown: [],
          priced_model: `gpt${CURSOR_UP}`,
        },
      } as unknown as Parameters<typeof creationLines>[0],
      false,
    );
    // The cost block carries the CLI's own colours; only the model line holds outside text.
    const model = created.find((line) => line.includes('Priced for model'));
    expectInert(model!);
    expect(model).toContain('gpt\\u{001b}[2A');
  });
});
