/**
 * Dead-export meta-test.
 *
 * Answers "is this export used?" mechanically: every exported symbol declared in
 * `src/**` must be referenced somewhere outside its defining file, or be recorded
 * in `tests/meta/dead-exports.allowlist.json` with a reason. The allowlist is the
 * only silencing mechanism; stale entries fail the same test, so the list can
 * only shrink (every deletion ticket removes entries).
 *
 * Reference semantics, chosen deliberately:
 * - A reference is a code identifier (TypeScript AST) in `src/`, `tests/` or
 *   `gui/src/`. Comments and string literals do not count — a name mentioned in
 *   prose is not a consumer.
 * - A re-export (`export { x } from './y.js'`, `export * from './y.js'`) is not a
 *   reference. A symbol kept alive only by a barrel must stay visible here so
 *   unused exports do not accumulate.
 * - Imports and uses from tests count as references: a symbol
 *   imported by a test is not dead.
 * - The scan is name-based (the plan's word-boundary scan), so a same-named
 *   symbol elsewhere can keep a definition alive. Duplicate exported names are a
 *   known blind spot, not an accident of the implementation.
 *
 * Properties are read-only; the test never rewrites the allowlist.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC_DIR = join(PACKAGE_ROOT, 'src');
const GUI_SRC_DIR = join(PACKAGE_ROOT, 'gui', 'src');
const ALLOWLIST_FILE = join(PACKAGE_ROOT, 'tests', 'meta', 'dead-exports.allowlist.json');
const ALLOWLIST_PATH = 'tests/meta/dead-exports.allowlist.json';
const REFERENCE_DIRS = [
  SRC_DIR,
  join(PACKAGE_ROOT, 'tests'),
  GUI_SRC_DIR,
  join(PACKAGE_ROOT, 'gui', 'e2e'),
];
const CODE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.jsx'];
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'coverage', '.git']);
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

interface Module {
  file: string;
  path: string;
  source: ts.SourceFile;
}

interface ExportedSymbol {
  file: string;
  path: string;
  name: string;
  kind: string;
  line: number;
}

interface AllowlistEntry {
  file: string;
  symbol: string;
  reason: string;
}

interface Analysis {
  modules: Module[];
  exportedSymbols: ExportedSymbol[];
  deadExports: ExportedSymbol[];
  deadGuiExports: ExportedSymbol[];
  /** Symbol name -> module paths that mention it as code. */
  referencedFrom: Map<string, string[]>;
}

interface Allowlist {
  entries: AllowlistEntry[];
  errors: string[];
}

function toPath(file: string): string {
  return relative(PACKAGE_ROOT, file).split(sep).join('/');
}

function scriptKind(file: string): ts.ScriptKind {
  if (file.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (file.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (file.endsWith('.js') || file.endsWith('.mjs') || file.endsWith('.cjs'))
    return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function walk(dir: string, found: string[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return found; // A reference root may be absent (e.g. gui/ not checked out).
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) walk(full, found);
      continue;
    }
    if (entry.name.endsWith('.d.ts')) continue;
    if (CODE_EXTENSIONS.some((extension) => entry.name.endsWith(extension))) found.push(full);
  }
  return found;
}

function parseModule(file: string): Module {
  const text = readFileSync(file, 'utf8');
  return {
    file,
    path: toPath(file),
    source: ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, scriptKind(file)),
  };
}

/** `parseDiagnostics` is not in the public `SourceFile` type but is set by `createSourceFile`. */
function parseDiagnostics(source: ts.SourceFile): ts.Diagnostic[] {
  return (source as ts.SourceFile & { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics ?? [];
}

/** Top-level exports declared in a module. Re-exports are not declarations. */
function collectExports(module: Module): ExportedSymbol[] {
  const symbols: ExportedSymbol[] = [];
  const add = (name: string, kind: string, at: ts.Node): void => {
    const line = module.source.getLineAndCharacterOfPosition(at.getStart(module.source)).line + 1;
    symbols.push({ file: module.file, path: module.path, name, kind, line });
  };
  for (const statement of module.source.statements) {
    const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
    const isExported =
      modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) === true;
    const isDefault =
      modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword) === true;
    if (ts.isExportDeclaration(statement)) {
      if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        // `export { x }` (no module specifier) exports a local declaration.
        if (!statement.moduleSpecifier) {
          for (const element of statement.exportClause.elements)
            add(element.name.text, 'local export', statement);
        }
      } else if (statement.exportClause && ts.isNamespaceExport(statement.exportClause)) {
        add(statement.exportClause.name.text, 'namespace re-export', statement);
      }
      continue; // `export … from` and `export *` are re-exports, not declarations.
    }
    if (!isExported) continue;
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) add(declaration.name.text, 'constant', statement);
      }
    } else if (ts.isFunctionDeclaration(statement)) {
      add(isDefault ? 'default' : (statement.name?.text ?? 'default'), 'function', statement);
    } else if (ts.isClassDeclaration(statement)) {
      add(isDefault ? 'default' : (statement.name?.text ?? 'default'), 'class', statement);
    } else if (ts.isInterfaceDeclaration(statement)) {
      add(statement.name.text, 'interface', statement);
    } else if (ts.isTypeAliasDeclaration(statement)) {
      add(statement.name.text, 'type', statement);
    } else if (ts.isEnumDeclaration(statement)) {
      add(statement.name.text, 'enum', statement);
    } else if (ts.isModuleDeclaration(statement)) {
      add(statement.name.getText(module.source), 'namespace', statement);
    }
  }
  return symbols;
}

/** Code identifiers in a module; comments, strings and re-export clauses are not references. */
function collectReferences(module: Module): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    // Principle 4: a barrel re-exporting a symbol must not keep it alive by itself.
    if (ts.isExportDeclaration(node)) return;
    if (ts.isIdentifier(node)) names.add(node.text);
    ts.forEachChild(node, visit);
  };
  module.source.forEachChild(visit);
  return names;
}

function symbolKey(symbol: ExportedSymbol): string {
  return `${symbol.path}#${symbol.name}`;
}

function entryKey(entry: AllowlistEntry): string {
  return `${entry.file}#${entry.symbol}`;
}

let cachedAnalysis: Analysis | undefined;

function analyze(): Analysis {
  if (cachedAnalysis) return cachedAnalysis;
  const modules = REFERENCE_DIRS.flatMap((dir) => walk(dir).sort()).map(parseModule);
  const exportedSymbols: ExportedSymbol[] = [];
  const guiExportedSymbols: ExportedSymbol[] = [];
  const seen = new Set<string>();
  for (const module of modules) {
    const inSrc = module.file.startsWith(SRC_DIR + sep);
    const inGuiSrc =
      module.file.startsWith(GUI_SRC_DIR + sep) && !/\.test\.tsx?$/.test(module.file);
    if (!inSrc && !inGuiSrc) continue;
    for (const symbol of collectExports(module)) {
      if (inGuiSrc && symbol.name === 'default') continue;
      const key = symbolKey(symbol);
      if (seen.has(key)) continue; // function overloads and duplicate statements
      seen.add(key);
      if (inSrc) exportedSymbols.push(symbol);
      else guiExportedSymbols.push(symbol);
    }
  }
  const referencedFrom = new Map<string, string[]>();
  for (const module of modules) {
    for (const name of collectReferences(module)) {
      const list = referencedFrom.get(name);
      if (list) list.push(module.path);
      else referencedFrom.set(name, [module.path]);
    }
  }
  const isDead = (symbol: ExportedSymbol): boolean =>
    (referencedFrom.get(symbol.name) ?? []).every((path) => path === symbol.path);
  const byPathAndName = (left: ExportedSymbol, right: ExportedSymbol): number =>
    left.path.localeCompare(right.path) || left.name.localeCompare(right.name);
  const deadExports = exportedSymbols.filter(isDead).sort(byPathAndName);
  const deadGuiExports = guiExportedSymbols.filter(isDead).sort(byPathAndName);
  cachedAnalysis = { modules, exportedSymbols, deadExports, deadGuiExports, referencedFrom };
  return cachedAnalysis;
}

let cachedAllowlist: Allowlist | undefined;

function allowlist(): Allowlist {
  if (cachedAllowlist) return cachedAllowlist;
  const errors: string[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(ALLOWLIST_FILE, 'utf8'));
  } catch (error) {
    cachedAllowlist = {
      entries: [],
      errors: [
        `${ALLOWLIST_PATH} could not be read as JSON: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
    return cachedAllowlist;
  }
  const rawEntries = (parsed as { entries?: unknown } | null)?.entries;
  if (typeof parsed !== 'object' || parsed === null || !Array.isArray(rawEntries)) {
    cachedAllowlist = {
      entries: [],
      errors: [`${ALLOWLIST_PATH} must be an object with an "entries" array.`],
    };
    return cachedAllowlist;
  }
  const entries: AllowlistEntry[] = [];
  const seen = new Set<string>();
  rawEntries.forEach((raw, index) => {
    const where = `entries[${index}]`;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      errors.push(`${where}: must be an object with "file", "symbol" and "reason".`);
      return;
    }
    const entry = raw as Record<string, unknown>;
    const unknownKeys = Object.keys(entry).filter(
      (key) => !['file', 'symbol', 'reason'].includes(key),
    );
    if (unknownKeys.length > 0) errors.push(`${where}: unknown key(s) ${unknownKeys.join(', ')}.`);
    const { file, symbol, reason } = entry;
    if (
      typeof file !== 'string' ||
      !file.startsWith('src/') ||
      file.includes('..') ||
      !/\.(ts|tsx)$/.test(file)
    ) {
      errors.push(`${where}: "file" must be a src/… .ts path relative to the package root.`);
      return;
    }
    if (typeof symbol !== 'string' || !(IDENTIFIER.test(symbol) || symbol === 'default')) {
      errors.push(`${where}: "symbol" must be an exported identifier.`);
      return;
    }
    if (typeof reason !== 'string' || reason.trim() === '' || reason.includes('\n')) {
      errors.push(`${where}: "reason" must be a non-empty one-line string.`);
      return;
    }
    const key = `${file}#${symbol}`;
    if (seen.has(key)) {
      errors.push(`${where}: duplicate entry for ${key}.`);
      return;
    }
    seen.add(key);
    entries.push({ file, symbol, reason });
  });
  cachedAllowlist = { entries, errors };
  return cachedAllowlist;
}

describe('dead-export meta-test', () => {
  it('parses the source tree and collects exports (sanity floor against a silent regression)', () => {
    const { modules, exportedSymbols } = analyze();
    const parseErrors = modules
      .filter((module) => parseDiagnostics(module.source).length > 0)
      .map(
        (module) =>
          `${module.path}: ${ts.flattenDiagnosticMessageText(parseDiagnostics(module.source)[0].messageText, ' ')}`,
      );
    expect(parseErrors, 'modules that no longer parse:').toEqual([]);
    expect(modules.length).toBeGreaterThan(100);
    expect(exportedSymbols.length).toBeGreaterThan(50);
  });

  it('keeps the allowlist well-formed', () => {
    expect(allowlist().errors, `${ALLOWLIST_PATH}:`).toEqual([]);
  });

  it('fails on exports with no references outside their own file', () => {
    const { deadExports } = analyze();
    const allowed = new Set(allowlist().entries.map(entryKey));
    const offenders = deadExports.filter((symbol) => !allowed.has(symbolKey(symbol)));
    const report = offenders.map(
      (symbol) =>
        `${symbol.path}:${symbol.line}  ${symbol.name} (${symbol.kind}) has no references outside its own file.\n` +
        `    Delete it, or record it in ${ALLOWLIST_PATH}:\n` +
        `    { "file": "${symbol.path}", "symbol": "${symbol.name}", "reason": "<why it must stay>" }`,
    );
    expect(report, 'exports with zero references in src/, tests/ and gui/src/:').toEqual([]);
  });

  it('fails on unused named exports in gui/src/', () => {
    const { deadGuiExports } = analyze();
    const report = deadGuiExports.map(
      (symbol) =>
        `${symbol.path}:${symbol.line}  ${symbol.name} (${symbol.kind}) has no references outside its own file.`,
    );
    expect(report, 'GUI named exports with zero external references:').toEqual([]);
  });

  it('fails on stale allowlist entries', () => {
    const { deadExports, exportedSymbols, referencedFrom } = analyze();
    const dead = new Set(deadExports.map(symbolKey));
    const exported = new Set(exportedSymbols.map(symbolKey));
    const problems: string[] = [];
    for (const entry of allowlist().entries) {
      const key = entryKey(entry);
      if (dead.has(key)) continue; // Still dead: the entry is doing its job.
      if (!exported.has(key)) {
        problems.push(
          `${key} is allowlisted, but ${entry.file} no longer exports "${entry.symbol}" (renamed or deleted).\n` +
            `    Remove the entry from ${ALLOWLIST_PATH}.`,
        );
        continue;
      }
      const references = (referencedFrom.get(entry.symbol) ?? []).filter(
        (path) => path !== entry.file,
      );
      problems.push(
        `${key} is allowlisted, but it now has references (${references.slice(0, 3).join(', ')}).\n` +
          `    Remove the entry from ${ALLOWLIST_PATH}.`,
      );
    }
    expect(problems, `stale entries in ${ALLOWLIST_PATH} (the list may only shrink):`).toEqual([]);
  });
});
