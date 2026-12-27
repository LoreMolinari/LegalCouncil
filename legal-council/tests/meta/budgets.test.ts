/**
 * Size-budget meta-test.
 *
 * Pins scripts/check-budgets.mjs against temp fixtures (never checked-in
 * oversized files): an oversized file fails naming it, an oversized function
 * fails naming it, a stale baseline entry fails, a baseline entry that grew
 * fails, an allowlisted offender passes, an in-budget tree passes, and the
 * real tree with the checked-in baseline passes.
 *
 * The function-length rule under test is documented in the script header:
 * named functions, methods, constructors and function/arrow expressions
 * assigned to a variable or property; length = signature line through
 * closing-brace line, inclusive.
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(PACKAGE_ROOT, 'scripts', 'check-budgets.mjs');
const FIXTURE_LIMITS = { file: 400, function: 60 };

interface BaselineFileEntry {
  file: string;
  lines: number;
  reason: string;
}

interface BaselineFunctionEntry {
  file: string;
  function: string;
  lines: number;
  reason: string;
}

interface Baseline {
  files: BaselineFileEntry[];
  functions: BaselineFunctionEntry[];
}

interface RunResult {
  status: number | null;
  output: string;
}

interface Fixture {
  root: string;
  write(relativePath: string, content: string): void;
  setBaseline(baseline: Baseline): void;
  run(): RunResult;
}

const fixtures: string[] = [];

afterAll(() => {
  for (const root of fixtures) rmSync(root, { recursive: true, force: true });
});

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'legal-council-budgets-'));
  fixtures.push(root);
  return {
    root,
    write(relativePath: string, content: string) {
      const file = join(root, relativePath);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    },
    setBaseline(baseline: Baseline) {
      writeFileSync(join(root, 'baseline.json'), JSON.stringify(baseline, null, 2));
    },
    run() {
      const result = spawnSync(
        process.execPath,
        [SCRIPT, '--root', root, 'src', '--baseline', join(root, 'baseline.json')],
        { encoding: 'utf8' },
      );
      return { status: result.status, output: `${result.stdout}${result.stderr}` };
    },
  };
}

function emptyBaseline(): Baseline {
  return { files: [], functions: [] };
}

/** A file with exactly `count` lines (newline-terminated). */
function fileWithLines(count: number): string {
  return `${Array.from({ length: count }, (_, index) => `// line ${index + 1}`).join('\n')}\n`;
}

/** A file whose only function spans exactly `count` lines (signature through closing brace). */
function fileWithFunction(name: string, count: number): string {
  const body = Array.from({ length: count - 2 }, (_, index) => `  void ${index};`);
  return [`export function ${name}(): void {`, ...body, '}'].join('\n') + '\n';
}

describe('size-budget meta-test', () => {
  it('fails on a file over 400 lines, naming the file and its length', () => {
    const tree = fixture();
    tree.write('src/big.ts', fileWithLines(FIXTURE_LIMITS.file + 1));
    tree.setBaseline(emptyBaseline());
    const { status, output } = tree.run();
    expect(status).toBe(1);
    expect(output).toContain('src/big.ts');
    expect(output).toContain(`${FIXTURE_LIMITS.file + 1} lines`);
  });

  it('fails on a function over 60 lines, naming the function', () => {
    const tree = fixture();
    tree.write('src/functions.ts', fileWithFunction('oversized', FIXTURE_LIMITS.function + 1));
    tree.setBaseline(emptyBaseline());
    const { status, output } = tree.run();
    expect(status).toBe(1);
    expect(output).toContain('oversized');
    expect(output).toContain(`${FIXTURE_LIMITS.function + 1} lines`);
  });

  it('fails on a stale baseline entry (an allowlisted offender that no longer offends)', () => {
    const tree = fixture();
    tree.write('src/small.ts', fileWithLines(10));
    tree.setBaseline({
      files: [{ file: 'src/small.ts', lines: 500, reason: 'fixture: no longer a real offender' }],
      functions: [
        {
          file: 'src/gone.ts',
          function: 'removed',
          lines: 90,
          reason: 'fixture: function disappeared',
        },
      ],
    });
    const { status, output } = tree.run();
    expect(status).toBe(1);
    expect(output).toContain('src/small.ts is allowlisted');
    expect(output).toContain('src/gone.ts#removed is allowlisted');
    expect(output).toContain('remove its entry');
  });

  it('fails when an allowlisted file grows past its recorded length', () => {
    const tree = fixture();
    tree.write('src/grew.ts', fileWithLines(FIXTURE_LIMITS.file + 10));
    tree.setBaseline({
      files: [
        {
          file: 'src/grew.ts',
          lines: FIXTURE_LIMITS.file + 1,
          reason: 'fixture: grew after being recorded',
        },
      ],
      functions: [],
    });
    const { status, output } = tree.run();
    expect(status).toBe(1);
    expect(output).toContain('src/grew.ts grew to');
    expect(output).toContain(`records ${FIXTURE_LIMITS.file + 1}`);
  });

  it('passes an in-budget fixture with an empty baseline', () => {
    const tree = fixture();
    tree.write(
      'src/ok.ts',
      `${fileWithFunction('atLimit', FIXTURE_LIMITS.function)}\n${fileWithLines(20)}`,
    );
    tree.setBaseline(emptyBaseline());
    const { status, output } = tree.run();
    expect(status).toBe(0);
    expect(output).toContain('Size budgets OK');
  });

  it('passes when offenders are listed in the baseline', () => {
    const tree = fixture();
    tree.write('src/big.ts', fileWithLines(FIXTURE_LIMITS.file + 1));
    tree.write('src/functions.ts', fileWithFunction('oversized', FIXTURE_LIMITS.function + 10));
    tree.setBaseline({
      files: [
        {
          file: 'src/big.ts',
          lines: FIXTURE_LIMITS.file + 1,
          reason: 'fixture: allowlisted on purpose',
        },
      ],
      functions: [
        {
          file: 'src/functions.ts',
          function: 'oversized',
          lines: FIXTURE_LIMITS.function + 10,
          reason: 'fixture: allowlisted on purpose',
        },
      ],
    });
    const { status, output } = tree.run();
    expect(status).toBe(0);
    expect(output).toContain('1 allowlisted files, 1 allowlisted functions');
  });

  it('passes on the real tree with the checked-in baseline', () => {
    const result = spawnSync(process.execPath, [SCRIPT], { cwd: PACKAGE_ROOT, encoding: 'utf8' });
    expect(`${result.stdout}${result.stderr}`).toContain('Size budgets OK');
    expect(result.status).toBe(0);
  });
});
