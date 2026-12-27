import { beforeAll, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { jsonPayload, makeTempHome, runCli, stripAnsi } from '../helpers/cli-contract.js';

const GOOD = `lawName: Legge Prova
articles:
  - number: '1'
    text: Primo articolo.
  - number: '2'
    text: Secondo articolo.
`;

// The second article has no text: the source is refused as a whole.
const BAD = `lawName: Legge Rotta
articles:
  - number: '1'
    text: Valido.
  - number: '2'
`;

let home: string;
let goodPath: string;
let badPath: string;

async function totalArticles(): Promise<number> {
  const status = await runCli(['corpus', 'status', '--json'], { home });
  return jsonPayload<{ total_articles: number }>(status).total_articles;
}

beforeAll(async () => {
  home = makeTempHome('lc-corpus-build-');
  goodPath = join(home, 'good.yaml');
  badPath = join(home, 'bad.yaml');
  writeFileSync(goodPath, GOOD);
  writeFileSync(badPath, BAD);
  expect((await runCli(['db', 'init'], { home })).status).toBe(0);
});

describe('lc corpus build', () => {
  it('rebuilding the same source keeps one row per article', async () => {
    expect((await runCli(['corpus', 'build', goodPath], { home })).status).toBe(0);
    expect((await runCli(['corpus', 'build', goodPath], { home })).status).toBe(0);
    expect(await totalArticles()).toBe(2);
  }, 60_000);

  it('a bad source with --clear fails and leaves the corpus as it was', async () => {
    const result = await runCli(['corpus', 'build', badPath, '--clear'], { home });
    expect(result.status).not.toBe(0);
    expect(result.stderr + result.stdout).toMatch(/article 2/i);
    expect(await totalArticles()).toBe(2);
  }, 60_000);

  it('stores the tag given with --corpus-version on every imported article', async () => {
    const result = await runCli(['corpus', 'build', goodPath, '--corpus-version', 'v2024.1'], {
      home,
    });
    expect(result.status).toBe(0);
    const out = stripAnsi(result.stdout);
    expect(out).toContain('Corpus update complete: 2 articles from "Legge Prova"');
    expect(out).toContain('Version: v2024.1');
    const db = new Database(join(home, '.legal-council', 'legal-council.db'), { readonly: true });
    try {
      const rows = db
        .prepare('SELECT DISTINCT corpus_version FROM law_articles WHERE law_name = ?')
        .all('Legge Prova');
      expect(rows).toEqual([{ corpus_version: 'v2024.1' }]);
    } finally {
      db.close();
    }
  }, 60_000);
});
