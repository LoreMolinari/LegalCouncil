import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { closeDb, openTestDb } from '../../src/db/index.js';
import {
  corpusRows,
  getCorpusStatus,
  loadDemoCorpus,
  parseCorpusSource,
  storeCorpusArticles,
} from '../../src/services/corpus.js';

let db: Database.Database;

beforeAll(() => {
  db = openTestDb();
});

afterAll(() => {
  closeDb();
});

const GOOD = `lawName: Legge Prova
articles:
  - number: '1'
    text: Primo articolo.
    effectiveDate: 2024-01-01
  - number: 2
    text: Secondo articolo.
`;

function build(raw: string, clear: boolean): number {
  return storeCorpusArticles(db, corpusRows(parseCorpusSource(raw), 'v1'), clear);
}

function articles(): Array<{ id: string; article_number: string; effective_date: string | null }> {
  return db
    .prepare('SELECT id, article_number, effective_date FROM law_articles ORDER BY article_number')
    .all() as Array<{ id: string; article_number: string; effective_date: string | null }>;
}

describe('corpus build', () => {
  it('rebuilding the same source does not duplicate articles', () => {
    expect(build(GOOD, true)).toBe(2);
    const first = articles();
    expect(build(GOOD, false)).toBe(2);
    expect(articles()).toEqual(first);
    expect(getCorpusStatus(db).total_articles).toBe(2);
    expect(first.map((row) => row.article_number)).toEqual(['1', '2']);
    expect(first[0]?.effective_date).toBe('2024-01-01');
  });

  it('refuses an invalid article before anything is written, so --clear keeps the corpus', () => {
    build(GOOD, true);
    const before = articles();
    const bad = `lawName: Legge Nuova
articles:
  - number: '1'
    text: Valido.
  - number: '2'
`;
    expect(() => build(bad, true)).toThrow(/article 2 .*text/i);
    expect(articles()).toEqual(before);
  });

  it('refuses unparseable sources and a missing law name', () => {
    expect(() => parseCorpusSource('lawName: [unclosed')).toThrow(/Invalid corpus/);
    expect(() => parseCorpusSource('articles: []')).toThrow(/lawName/);
    expect(() =>
      parseCorpusSource(`lawName: X
articles:
  - number: '1'
    text: A
  - number: '1'
    text: B
`),
    ).toThrow(/twice/);
  });

  it('refuses a date that is not a real YYYY-MM-DD date', () => {
    for (const date of ["'banana'", "'2024-02-30'", "'2024-1-5'", "' 2024-01-01'"]) {
      expect(() =>
        parseCorpusSource(
          `lawName: X\narticles:\n  - number: '1'\n    text: A\n    validFrom: ${date}\n`,
        ),
      ).toThrow(/validFrom .*YYYY-MM-DD/);
    }
    const source = parseCorpusSource(
      `lawName: X\narticles:\n  - number: '1'\n    text: A\n    validTo: '2024-02-29'\n`,
    );
    expect(source.articles[0]?.validTo).toBe('2024-02-29');
  });

  it('refuses a source whose aliases expand to too much article text', () => {
    const text = 'x'.repeat(100_000);
    const items = Array.from({ length: 201 }, (_, index) => `  - { number: '${index}', text: *t }`);
    const source = (count: number) =>
      `lawName: X\nbody: &t ${text}\narticles:\n${items.slice(0, count).join('\n')}\n`;
    expect(source(201).length).toBeLessThan(200_000);
    expect(() => parseCorpusSource(source(201))).toThrow(/exceeds 20,000,000 characters/);
    expect(parseCorpusSource(source(200)).articles).toHaveLength(200);
  });

  it('a clear and import that fails while writing leaves the previous corpus', () => {
    build(GOOD, true);
    const before = articles();
    const rows = corpusRows(parseCorpusSource(GOOD), 'v2');
    // A row the database refuses (NOT NULL text) after the clear has run.
    const broken = [...rows, { ...rows[0]!, id: 'broken', text: null as unknown as string }];
    expect(() => storeCorpusArticles(db, broken, true)).toThrow();
    expect(articles()).toEqual(before);
  });
});

describe('demo corpus', () => {
  it('building the same law and article after the demo replaces the article', () => {
    storeCorpusArticles(db, [], true);
    const loaded = loadDemoCorpus(db);
    const total = getCorpusStatus(db).total_articles;
    const civil = loaded.find((law) => law.law_name.startsWith('Codice Civile'))!;
    build(`lawName: ${civil.law_name}\narticles:\n  - number: '1173'\n    text: Testo.\n`, false);
    expect(getCorpusStatus(db).total_articles).toBe(total);
  });

  it('clears with --clear in the same transaction as the load', () => {
    build(GOOD, true);
    const before = articles();
    db.exec(`CREATE TEMP TRIGGER refuse_demo BEFORE INSERT ON law_articles
      WHEN NEW.corpus_version = 'demo' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    try {
      expect(() => loadDemoCorpus(db, true)).toThrow(/refused/);
    } finally {
      db.exec('DROP TRIGGER temp.refuse_demo');
    }
    expect(articles()).toEqual(before);

    const loaded = loadDemoCorpus(db, true);
    const total = loaded.reduce((sum, law) => sum + law.count, 0);
    expect(getCorpusStatus(db).total_articles).toBe(total);
    expect(getCorpusStatus(db).laws).not.toContain('Legge Prova');
  });

  it('marks every demo law and article as illustrative, not statutory', () => {
    storeCorpusArticles(db, [], true);
    loadDemoCorpus(db);
    const rows = db.prepare('SELECT law_name, text FROM law_articles').all() as Array<{
      law_name: string;
      text: string;
    }>;
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.law_name).toMatch(/\(testo dimostrativo\)$/);
      expect(row.text).toMatch(/^\[Testo dimostrativo, non normativo\] /);
    }
  });
});
