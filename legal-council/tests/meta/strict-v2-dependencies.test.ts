import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';

const sourceDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');
const directory = join(sourceDirectory, 'db');
const engineDirectory = join(sourceDirectory, 'engine');

function engineDependencies(name: string, text: string): string[] {
  const violations: string[] = [];
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const check = (specifier: ts.Node | undefined): void => {
    if (!specifier || !ts.isStringLiteral(specifier) || !specifier.text.startsWith('.')) return;
    const target = resolve(directory, dirname(name), specifier.text);
    const fromEngine = relative(engineDirectory, target);
    if (!fromEngine || (!fromEngine.startsWith(`..${sep}`) && fromEngine !== '..')) {
      violations.push(`${name}: ${specifier.text}`);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) check(node.moduleSpecifier);
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      check(node.moduleReference.expression);
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
      check(node.argument.literal);
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      check(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return violations;
}

it('rejects runtime and type-only engine dependencies in all supported forms', () => {
  const source = `
    import type { Identity } from '../engine/contract.js';
    import { type Identity as InlineIdentity } from '../engine/contract.js';
    export type { Identity } from '../engine/contract.js';
    type ImportedIdentity = import('../engine/contract.js').Identity;
    import legacy = require('../engine/contract.js');
    const dynamic = import('../engine/contract.js');
    const required = require('../engine/contract.js');
    import type { Allowed } from '../types/engine.js';
  `;
  expect(engineDependencies('strict-v2-example.ts', source)).toEqual(
    Array(7).fill('strict-v2-example.ts: ../engine/contract.js'),
  );
});

it('keeps strict v2 database modules free of engine dependencies', () => {
  const violations = readdirSync(directory)
    .filter((file) => /^strict-v2.*\.ts$/.test(file))
    .flatMap((name) => engineDependencies(name, readFileSync(join(directory, name), 'utf8')));
  expect(violations).toEqual([]);
});

it('keeps strict v2 modules independent of durable prototype modules', () => {
  const violations = [directory, engineDirectory].flatMap((sourceDir) =>
    readdirSync(sourceDir)
      .filter((file) => /^strict-.*v2.*\.ts$/.test(file))
      .flatMap((name) => {
        const source = ts.createSourceFile(
          name,
          readFileSync(join(sourceDir, name), 'utf8'),
          ts.ScriptTarget.Latest,
          true,
        );
        const found: string[] = [];
        const visit = (node: ts.Node): void => {
          if (ts.isStringLiteral(node) && /^\.{1,2}\/.*(?:^|\/)durable-[^/]*\.js$/.test(node.text))
            found.push(`${name}: ${node.text}`);
          ts.forEachChild(node, visit);
        };
        visit(source);
        return found;
      }),
  );
  expect(violations).toEqual([]);
});

it('keeps the strict v1 installer outside the production isolation dependency', () => {
  const source = readFileSync(join(directory, 'strict-v2-legacy-isolation.ts'), 'utf8');
  expect(source).not.toMatch(/['"]\.\/strict-schema\.js['"]/);
  expect(source).toMatch(/['"]\.\/strict-v1-schema-definition\.js['"]/);
});

it('keeps production recovery independent of durable prototype modules', () => {
  for (const file of [
    join(directory, 'run-recovery.ts'),
    join(directory, 'legacy-durable-recovery.ts'),
    join(sourceDirectory, 'services', 'run-recovery.ts'),
  ]) {
    const source = ts.createSourceFile(
      file,
      readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const imports: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteral(node) && /^\.{1,2}\/.*(?:^|\/)durable-[^/]*\.js$/.test(node.text))
        imports.push(node.text);
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(imports, file).toEqual([]);
  }
});
