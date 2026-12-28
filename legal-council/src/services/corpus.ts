import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as yaml from 'js-yaml';
import type { CorpusArticle } from '../types/domain.js';
import {
  clearLawArticles,
  listLawNames,
  totalArticleCount,
  upsertCorpusArticles,
} from '../db/law_articles.js';
import { isIsoDate } from './cases.js';

const DEMO_CORPUS_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../data/corpus');

/** Article text one source may hold, summed after YAML aliases are expanded. */
const MAX_CORPUS_TEXT_CHARS = 20_000_000;

/**
 * Load the bundled demo laws. The rows get the same ids `corpus build` gives, so building the
 * same law and article later replaces the demo article instead of counting it twice. With
 * `clear`, the clear and the load commit together.
 */
export function loadDemoCorpus(
  db: Database.Database,
  clear = false,
): Array<{ law_name: string; count: number }> {
  const corpora = readdirSync(DEMO_CORPUS_DIR)
    .filter((file) => file.endsWith('.yaml'))
    .sort()
    .map((file) => {
      const corpus = parseCorpusSource(readFileSync(join(DEMO_CORPUS_DIR, file), 'utf8'));
      return { law_name: corpus.lawName, rows: corpusRows(corpus, 'demo') };
    });
  return db.transaction(() => {
    if (clear) clearLawArticles(db);
    return corpora.map(({ law_name, rows }) => ({
      law_name,
      count: upsertCorpusArticles(db, rows),
    }));
  })();
}

/** A corpus source file (YAML or JSON) after validation. */
export interface CorpusSource {
  lawName: string;
  articles: Array<{
    number: string;
    text: string;
    effectiveDate: string | null;
    validFrom: string | null;
    validTo: string | null;
    isRepealed: boolean;
  }>;
}

type SourceArticle = CorpusSource['articles'][number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** YAML reads an unquoted 2024-01-01 as a Date; the corpus stores the date as YYYY-MM-DD text. */
function optionalDate(value: unknown, field: string, where: string): string | null {
  if (value === undefined || value === null) return null;
  if (value instanceof Date && !Number.isNaN(value.getTime()))
    return value.toISOString().slice(0, 10);
  if (typeof value === 'string' && isIsoDate(value)) return value;
  throw new Error(`Invalid corpus: ${where} has an invalid ${field} (expected YYYY-MM-DD)`);
}

function validArticle(value: unknown, index: number): SourceArticle {
  const position = `article ${index + 1}`;
  if (!isRecord(value)) throw new Error(`Invalid corpus: ${position} is not an object`);
  const number = typeof value.number === 'number' ? String(value.number) : value.number;
  if (typeof number !== 'string' || number.trim() === '')
    throw new Error(`Invalid corpus: ${position} has no number`);
  const where = `${position} (number ${number})`;
  if (typeof value.text !== 'string' || value.text.trim() === '')
    throw new Error(`Invalid corpus: ${where} has no text`);
  if (value.isRepealed !== undefined && typeof value.isRepealed !== 'boolean')
    throw new Error(`Invalid corpus: ${where} has a non-boolean isRepealed`);
  return {
    number: number.trim(),
    text: value.text,
    effectiveDate: optionalDate(value.effectiveDate, 'effectiveDate', where),
    validFrom: optionalDate(value.validFrom, 'validFrom', where),
    validTo: optionalDate(value.validTo, 'validTo', where),
    isRepealed: value.isRepealed === true,
  };
}

/**
 * Parse and validate a corpus source as a whole, so nothing is written when any article is
 * invalid. Throws an Error naming the first problem.
 */
export function parseCorpusSource(raw: string): CorpusSource {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    try {
      parsed = yaml.load(raw);
    } catch (err) {
      throw new Error(
        `Invalid corpus source: ${err instanceof Error ? err.message : String(err)}`,
        {
          cause: err,
        },
      );
    }
  }
  if (!isRecord(parsed) || typeof parsed.lawName !== 'string' || parsed.lawName.trim() === '')
    throw new Error('Invalid corpus format: expected { lawName, articles[] }');
  if (!Array.isArray(parsed.articles))
    throw new Error('Invalid corpus format: expected { lawName, articles[] }');
  const articles = parsed.articles.map(validArticle);
  const textChars = articles.reduce((total, article) => total + article.text.length, 0);
  if (textChars > MAX_CORPUS_TEXT_CHARS)
    throw new Error(
      `Invalid corpus: the article text exceeds ${MAX_CORPUS_TEXT_CHARS.toLocaleString('en')} characters`,
    );
  const seen = new Set<string>();
  for (const article of articles) {
    if (seen.has(article.number))
      throw new Error(`Invalid corpus: article number ${article.number} appears twice`);
    seen.add(article.number);
  }
  return { lawName: parsed.lawName, articles };
}

/** A stable id per law and article number, so a rebuild replaces an article instead of adding it. */
function corpusArticleId(lawName: string, articleNumber: string): string {
  return `corpus_${createHash('sha256')
    .update(JSON.stringify([lawName, articleNumber]))
    .digest('hex')}`;
}

/** The rows a validated source stores, tagged with `version`. */
export function corpusRows(corpus: CorpusSource, version: string): CorpusArticle[] {
  return corpus.articles.map((article) => ({
    id: corpusArticleId(corpus.lawName, article.number),
    law_name: corpus.lawName,
    article_number: article.number,
    text: article.text,
    effective_date: article.effectiveDate,
    valid_from: article.validFrom,
    valid_to: article.validTo,
    is_repealed: article.isRepealed,
    corpus_version: version,
  }));
}

/** Replace or extend the local corpus through the persistence adapter. The clear and the inserts commit together. */
export function storeCorpusArticles(
  db: Database.Database,
  rows: CorpusArticle[],
  clear = false,
): number {
  return db.transaction(() => {
    if (clear) clearLawArticles(db);
    return upsertCorpusArticles(db, rows);
  })();
}

/** Persisted corpus status for CLI and API consumers. */
export function getCorpusStatus(db: Database.Database): {
  total_articles: number;
  laws: string[];
} {
  return { total_articles: totalArticleCount(db), laws: listLawNames(db).sort() };
}
