import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import en from './en';
import it_ from './it';

type Tree = { [key: string]: string | Tree };

/** Dotted key -> text for a nested resource object. */
function flatten(tree: Tree, prefix = ''): string[] {
  return Object.entries(tree).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return typeof value === 'string' ? [path] : flatten(value, path);
  });
}

const SRC = join(__dirname, '..', '..');
/** Any quoted dotted name in production code. Catches keys chosen by a ternary inside t(). */
const QUOTED_KEY = /(['"`])([A-Za-z][\w]*(?:\.[A-Za-z_][\w]*)+)\1/g;

/** Production source files under src/ (tests excluded: they may name keys that do not exist). */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'i18n' ? [] : sourceFiles(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && !name.endsWith('.d.ts')
      ? [path]
      : [];
  });
}

/**
 * Keys the UI reads. A literal `t('a.b')` names one key. A template such as
 * t(`runs.status.${status}`) names every key under its fixed prefix.
 */
function usedKeys(): { literal: Set<string>; prefixes: string[] } {
  const literal = new Set<string>();
  const prefixes: string[] = [];
  const call = /\bt\(\s*(['"`])([^'"`]+)\1/g;
  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(QUOTED_KEY)) literal.add(match[2]);
    for (const match of text.matchAll(call)) {
      const key = match[2];
      if (key.includes('${')) prefixes.push(key.slice(0, key.indexOf('${')));
      else literal.add(key);
    }
  }
  return { literal, prefixes };
}

/** i18next plural forms (`x_one`, `x_other`) are read through the base key `x`. */
const PLURAL = /_(zero|one|two|few|many|other)$/;
const pluralBase = (key: string): string => key.replace(PLURAL, '');

const enKeys = flatten(en as Tree);
const itKeys = flatten(it_ as Tree);
const { literal, prefixes } = usedKeys();

describe('i18n key usage', () => {
  it('every key in the English tree is used by the UI', () => {
    const unused = enKeys.filter(
      (key) =>
        !literal.has(key) &&
        !literal.has(pluralBase(key)) &&
        !prefixes.some((p) => key.startsWith(p)),
    );
    expect(unused, 'delete these keys or reference them').toEqual([]);
  });

  it('every key the UI names exists in the English tree', () => {
    const enSet = new Set(enKeys.map(pluralBase));
    const missing = [...literal].filter((key) => !enSet.has(key));
    expect(missing).toEqual([]);
  });

  it('has a label for every run status, so the status union and the tree cannot drift', () => {
    const statuses = [
      'pending',
      'running',
      'stopping',
      'completed',
      'stopped_at_cap',
      'stopped',
      'errored',
    ];
    const enSet = new Set(enKeys);
    expect(statuses.filter((s) => !enSet.has(`runs.status.${s}`))).toEqual([]);
    expect(statuses.filter((s) => !itKeys.includes(`runs.status.${s}`))).toEqual([]);
  });

  it('keeps Italian and English keys identical', () => {
    expect(itKeys.filter((k) => !enKeys.includes(k))).toEqual([]);
    expect(enKeys.filter((k) => !itKeys.includes(k))).toEqual([]);
  });
});
