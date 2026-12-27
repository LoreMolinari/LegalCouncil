#!/usr/bin/env node
/**
 * Size-budget check for source and GUI modules.
 *
 * Fails when:
 *   - a scanned file is longer than FILE_LIMIT (400) lines;
 *   - a scanned function is longer than FUNCTION_LIMIT (60) lines;
 *   - an offender is new (not in the checked-in baseline);
 *   - an allowlisted file/function grew past its recorded line ceiling;
 *   - the baseline is missing/malformed or has stale entries (an allowlisted
 *     file/function no longer offends or disappeared). The baseline may only
 *     shrink.
 *
 * Usage:
 *   node scripts/check-budgets.mjs [dir ...] [--root <dir>] [--baseline <file>]
 *
 * - `dir` arguments are resolved against `--root` and default to `src` and
 *   `gui/src`. `--root` defaults to the package root (the parent of scripts/).
 * - Reported paths are relative to `--root` when the file is under it,
 *   absolute otherwise.
 * - `--baseline` defaults to `<root>/tests/meta/size-budgets.allowlist.json`.
 *
 * Scope decision: `src/**` and `gui/src/**` only. `tests/**` is
 * deliberately out of scope. The GUI's own test files live under
 * `gui/src/` and are therefore scanned like any other file there.
 *
 * File length is counted like `wc -l` (newline count), plus one line when the
 * file does not end with a newline. Only files > 400 lines are offenders
 * (exactly 400 passes).
 *
 * Function-length rule (TypeScript compiler API; no regex):
 *   counted = function declarations, class and object methods, constructors,
 *             getters/setters, and function/arrow expressions assigned to a
 *             variable, class property or object property. Anonymous inline
 *             callbacks (for example `xs.map(x => ...)` arguments) are not
 *             counted: they have no stable name a baseline could name.
 *   length  = last line of the function - first line + 1, physical lines,
 *             signature through closing brace. Only functions > 60 lines are
 *             offenders (exactly 60 passes).
 *   name    = declaration/method name, or the variable/property name for
 *             assigned functions. An anonymous default-exported function is
 *             named `<default>`.
 *
 * Baseline entries match by display path (files) and display path + function
 * name (functions), like tests/meta/dead-exports.allowlist.json: two same-named
 * functions in one file share one entry. Entries record the measured length as
 * a ceiling - the check fails when an allowlisted file/function grows past it.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const FILE_LIMIT = 400;
const FUNCTION_LIMIT = 60;
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = resolve(SCRIPT_DIR, '..');
const DEFAULT_DIRS = ['src', 'gui/src'];
const DEFAULT_BASELINE = join('tests', 'meta', 'size-budgets.allowlist.json');
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts'];
const BASELINE_PATH = 'tests/meta/size-budgets.allowlist.json';
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'coverage', '.git', '.cache']);

/** Offenders: { files, functions }, both sorted by path. */
function measureFiles(root, dirs, problems) {
  const files = [];
  const functions = [];
  for (const dir of dirs) {
    const absolute = isAbsolute(dir) ? dir : resolve(root, dir);
    if (!isDirectory(absolute)) {
      problems.push(`scanned directory ${dir} is not a directory under ${root}.`);
      continue;
    }
    for (const file of walk(absolute)) collectFile(file, files, functions);
  }
  files.sort((left, right) => left.path.localeCompare(right.path));
  functions.sort((left, right) => left.path.localeCompare(right.path) || left.line - right.line);
  return { files, functions };
}

function isDirectory(dir) {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function collectFile(file, files, functions) {
  const text = readFileSync(file, 'utf8');
  const lines = countLines(text);
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, scriptKind(file));
  functions.push(...collectFunctions(source, file));
  if (lines > FILE_LIMIT) files.push({ file, path: displayPath(file), lines });
}

function walk(dir, found = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) walk(full, found);
      continue;
    }
    if (entry.name.endsWith('.d.ts')) continue;
    if (SOURCE_EXTENSIONS.some((extension) => entry.name.endsWith(extension))) found.push(full);
  }
  return found;
}

function scriptKind(file) {
  if (file.endsWith('.tsx')) return ts.ScriptKind.TSX;
  return ts.ScriptKind.TS;
}

/** Physical line count: `wc -l` semantics plus a final unterminated line. */
function countLines(text) {
  if (text === '') return 0;
  let lines = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') lines += 1;
  }
  if (!text.endsWith('\n')) lines += 1;
  return lines;
}

let packageRoot = PACKAGE_ROOT;

/** Path shown in the report and used in baseline entries. */
function displayPath(file) {
  const rel = relative(packageRoot, file);
  if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)) return rel.split(sep).join('/');
  return file.split(sep).join('/');
}

/** Skip parentheses/assertions so `const f = (() => {}) as T` is still counted. */
function outermost(node) {
  let current = node;
  while (
    ts.isParenthesizedExpression(current.parent) ||
    ts.isAsExpression(current.parent) ||
    ts.isSatisfiesExpression(current.parent) ||
    ts.isNonNullExpression(current.parent)
  ) {
    current = current.parent;
  }
  return current;
}

/**
 * Named functions over FUNCTION_LIMIT lines. Rule documented in the header.
 * Nested named functions are counted too - they are still a function.
 */
function collectFunctions(source, file) {
  const found = [];
  const path = displayPath(file);
  const add = (name, node) => {
    const length = lineSpan(source, node);
    if (length <= FUNCTION_LIMIT) return;
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    found.push({ file, path, name, line, lines: length });
  };
  const nameText = (node) =>
    ts.isIdentifier(node) || ts.isStringLiteral(node) || ts.isNumericLiteral(node)
      ? node.text
      : node.getText(source);

  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && node.body) {
      add(node.name ? node.name.text : '<default>', node);
    } else if (ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
      const parent = outermost(node).parent;
      if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name))
        add(parent.name.text, node);
      else if (ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent))
        add(nameText(parent.name), node);
      else if (ts.isExportAssignment(parent)) add('<default>', node);
    } else if (ts.isMethodDeclaration(node) && node.body) {
      add(nameText(node.name), node);
    } else if (ts.isConstructorDeclaration(node) && node.body) {
      add('constructor', node);
    } else if (ts.isGetAccessorDeclaration(node) && node.body) {
      add(`get ${nameText(node.name)}`, node);
    } else if (ts.isSetAccessorDeclaration(node) && node.body) {
      add(`set ${nameText(node.name)}`, node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found.sort((left, right) => left.line - right.line);
}

/** Last line of the node minus first line, inclusive. */
function lineSpan(source, node) {
  const start = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
  const end = source.getLineAndCharacterOfPosition(node.getEnd() - 1).line;
  return end - start + 1;
}

function parseArgs(argv) {
  const errors = [];
  const dirs = [];
  let root = PACKAGE_ROOT;
  let baseline = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--root' || arg === '--baseline') {
      const value = argv[index + 1];
      if (value === undefined) {
        errors.push(`${arg} needs a value`);
        continue;
      }
      index += 1;
      if (arg === '--root') root = resolve(value);
      else baseline = resolve(value);
    } else if (arg === '--help' || arg === '-h') {
      console.log(usage());
      process.exit(0);
    } else if (arg.startsWith('-')) {
      errors.push(`unknown option ${arg}`);
    } else {
      dirs.push(arg);
    }
  }
  return {
    dirs: dirs.length > 0 ? dirs : DEFAULT_DIRS,
    root,
    baseline: baseline ?? join(root, DEFAULT_BASELINE),
    errors,
  };
}

function usage() {
  return [
    'Usage: node scripts/check-budgets.mjs [dir ...] [--root <dir>] [--baseline <file>]',
    '',
    `Fails on files > ${FILE_LIMIT} lines and functions > ${FUNCTION_LIMIT} lines,`,
    'unless the offender is listed in the baseline (which may only shrink).',
    `Default dirs: ${DEFAULT_DIRS.join(', ')} (relative to --root, default the package root).`,
    `Default baseline: ${DEFAULT_BASELINE} (relative to --root).`,
  ].join('\n');
}

/** Load and validate the baseline. Returns { files, functions, errors, fatal }. */
function loadBaseline(file) {
  const errors = [];
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    errors.push(
      `baseline ${BASELINE_PATH} could not be read: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { files: [], functions: [], errors, fatal: true };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    errors.push(`${BASELINE_PATH} must be a JSON object with "files" and "functions" arrays.`);
    return { files: [], functions: [], errors, fatal: true };
  }
  const files = validateEntries(parsed.files, 'files', ['file', 'lines', 'reason'], errors);
  const functions = validateEntries(
    parsed.functions,
    'functions',
    ['file', 'function', 'lines', 'reason'],
    errors,
  );
  const seen = new Set();
  for (const [kind, entries, keyOf] of [
    ['files', files, (entry) => entry.file],
    ['functions', functions, (entry) => `${entry.file}#${entry.function}`],
  ]) {
    for (const entry of entries) {
      const key = `${kind}:${keyOf(entry)}`;
      if (seen.has(key))
        errors.push(`${BASELINE_PATH} has a duplicate ${kind} entry for ${keyOf(entry)}.`);
      seen.add(key);
    }
  }
  return { files, functions, errors, fatal: false };
}

function validateEntries(raw, kind, keys, errors) {
  if (!Array.isArray(raw)) {
    errors.push(`${BASELINE_PATH} must have a "${kind}" array.`);
    return [];
  }
  const entries = [];
  raw.forEach((entry, index) => {
    const where = `${kind}[${index}]`;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      errors.push(`${where} must be an object with ${keys.map((key) => `"${key}"`).join(', ')}.`);
      return;
    }
    const unknown = Object.keys(entry).filter((key) => !keys.includes(key));
    if (unknown.length > 0) errors.push(`${where} has unknown key(s): ${unknown.join(', ')}.`);
    const { file, reason, lines } = entry;
    const name = kind === 'functions' ? entry.function : undefined;
    if (typeof file !== 'string' || file.trim() === '' || file.includes('\\')) {
      errors.push(`${where}."file" must be a non-empty path using "/" separators.`);
      return;
    }
    if (
      typeof lines !== 'number' ||
      !Number.isInteger(lines) ||
      lines <= (kind === 'files' ? FILE_LIMIT : FUNCTION_LIMIT)
    ) {
      errors.push(`${where}."lines" must be the measured length (an integer above the limit).`);
      return;
    }
    if (typeof reason !== 'string' || reason.trim() === '' || reason.includes('\n')) {
      errors.push(`${where}."reason" must be a non-empty one-line string.`);
      return;
    }
    if (kind === 'functions' && (typeof name !== 'string' || name.trim() === '')) {
      errors.push(`${where}."function" must be a non-empty function name.`);
      return;
    }
    entries.push(
      kind === 'files' ? { file, lines, reason } : { file, function: name, lines, reason },
    );
  });
  return entries;
}

function main(argv) {
  const { dirs, root, baseline, errors: argErrors } = parseArgs(argv);
  if (argErrors.length > 0) {
    console.error(`${argErrors.join('\n')}\n\n${usage()}`);
    process.exit(1);
  }
  packageRoot = root;
  const problems = [];
  const offenders = measureFiles(root, dirs, problems);
  if (problems.length > 0) {
    console.error(`Size-budget scan failed:\n`);
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }
  const baselineData = loadBaseline(baseline);
  if (baselineData.fatal) {
    console.error(`Size-budget baseline is not usable:\n`);
    for (const problem of baselineData.errors) console.error(`  - ${problem}`);
    process.exit(1);
  }
  problems.push(...baselineData.errors);

  // A baseline entry may only shrink: growth past its recorded length fails.
  for (const entry of baselineData.files) {
    const current = offenders.files.find((candidate) => candidate.path === entry.file);
    if (current && current.lines > entry.lines) {
      problems.push(
        `${entry.file} grew to ${current.lines} lines; the baseline records ${entry.lines}. Split the file back under ${entry.lines} lines or below ${FILE_LIMIT + 1}.`,
      );
    }
  }
  for (const entry of baselineData.functions) {
    const current = offenders.functions
      .filter((candidate) => candidate.path === entry.file && candidate.name === entry.function)
      .reduce((longest, candidate) => (candidate.lines > longest ? candidate.lines : longest), 0);
    if (current > entry.lines) {
      problems.push(
        `${entry.file}#${entry.function} grew to ${current} lines; the baseline records ${entry.lines}. Split the function back under ${entry.lines} lines or below ${FUNCTION_LIMIT + 1}.`,
      );
    }
  }

  const newFiles = offenders.files.filter(
    (entry) => !baselineData.files.some((allowed) => allowed.file === entry.path),
  );
  const newFunctions = offenders.functions.filter(
    (entry) =>
      !baselineData.functions.some(
        (allowed) => allowed.file === entry.path && allowed.function === entry.name,
      ),
  );
  for (const entry of newFiles) {
    problems.push(
      `${entry.path} is ${entry.lines} lines (limit ${FILE_LIMIT}).\n` +
        `    Split the file, or (only with a reason) add to ${BASELINE_PATH}:\n` +
        `    { "file": "${entry.path}", "lines": ${entry.lines}, "reason": "<why it must wait>" }`,
    );
  }
  for (const entry of newFunctions) {
    problems.push(
      `${entry.path}:${entry.line} function "${entry.name}" is ${entry.lines} lines (limit ${FUNCTION_LIMIT}).\n` +
        `    Split the function, or (only with a reason) add to ${BASELINE_PATH}:\n` +
        `    { "file": "${entry.path}", "function": "${entry.name}", "lines": ${entry.lines}, "reason": "<why it must wait>" }`,
    );
  }

  // Stale entries: allowlisted offenders that no longer offend or disappeared.
  for (const entry of baselineData.files) {
    const current = offenders.files.find((candidate) => candidate.path === entry.file);
    if (!current) {
      problems.push(
        `${entry.file} is allowlisted, but no file at that path exceeds ${FILE_LIMIT} lines: remove its entry from ${BASELINE_PATH}.`,
      );
    }
  }
  for (const entry of baselineData.functions) {
    const current = offenders.functions.find(
      (candidate) => candidate.path === entry.file && candidate.name === entry.function,
    );
    if (!current) {
      problems.push(
        `${entry.file}#${entry.function} is allowlisted, but no function with that name exceeds ${FUNCTION_LIMIT} lines: remove its entry from ${BASELINE_PATH}.`,
      );
    }
  }

  const allowedFiles = baselineData.files.length;
  const allowedFunctions = baselineData.functions.length;
  if (problems.length > 0) {
    console.error(
      `Size budgets violated (files > ${FILE_LIMIT} lines, functions > ${FUNCTION_LIMIT} lines):\n`,
    );
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error(
      `\nBaseline: ${baseline} (${allowedFiles} files, ${allowedFunctions} functions). The list may only shrink; see ${BASELINE_PATH}.`,
    );
    process.exit(1);
  }
  console.log(
    `Size budgets OK: ${allowedFiles} allowlisted files, ${allowedFunctions} allowlisted functions, 0 new offenders ` +
      `(limits: files > ${FILE_LIMIT}, functions > ${FUNCTION_LIMIT}; scanned: ${dirs.join(', ')}).`,
  );
}

main(process.argv.slice(2));
