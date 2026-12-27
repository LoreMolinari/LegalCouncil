import { describe, expect, it } from 'vitest';
import en from './en';
import it_ from './it';

type Tree = { [key: string]: string | Tree };

/** Flattens a nested resource object into dotted keys, mapping each key to its text. */
function flatten(tree: Tree, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') out.set(path, value);
    else for (const [k, v] of flatten(value, path)) out.set(k, v);
  }
  return out;
}

const enKeys = flatten(en as Tree);
const itKeys = flatten(it_ as Tree);

describe('i18n resources', () => {
  it('have the same keys in English and Italian', () => {
    expect([...itKeys.keys()].filter((k) => !enKeys.has(k))).toEqual([]);
    expect([...enKeys.keys()].filter((k) => !itKeys.has(k))).toEqual([]);
  });

  it('have no empty strings', () => {
    for (const [key, value] of [...enKeys, ...itKeys]) {
      expect(value.trim(), key).not.toBe('');
    }
  });

  it('label simulated outcomes as simulated in both languages', () => {
    expect(enKeys.get('common.simulatedLabel')).toMatch(/simulat/i);
    expect(itKeys.get('common.simulatedLabel')).toMatch(/simulat/i);
    expect(enKeys.get('results.simulatedBadge')).toMatch(/simulat/i);
    expect(itKeys.get('results.simulatedBadge')).toMatch(/simulat/i);
  });
});
