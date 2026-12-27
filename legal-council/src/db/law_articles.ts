/**
 * The `law_articles` table: the corpus written by `lc corpus build|demo` and read
 * for its summary. Insights and the engine do not read law articles.
 */

import Database from 'better-sqlite3';
import type { CorpusArticle } from '../types/domain.js';

/**
 * Insert-or-replace corpus articles in one transaction. Shared by `corpus build`
 * and `corpus demo`; the caller supplies the ids.
 */
export function upsertCorpusArticles(db: Database.Database, rows: CorpusArticle[]): number {
  const insert = db.prepare(
    `INSERT OR REPLACE INTO law_articles (id, law_name, article_number, text, effective_date, valid_from, valid_to, is_repealed, corpus_version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  db.transaction((items: CorpusArticle[]) => {
    for (const r of items) {
      insert.run(
        r.id,
        r.law_name,
        r.article_number,
        r.text,
        r.effective_date,
        r.valid_from,
        r.valid_to,
        r.is_repealed ? 1 : 0,
        r.corpus_version,
      );
    }
  })(rows);
  return rows.length;
}

/** Remove every law article (used by `corpus build --clear` and `corpus demo --clear`). */
export function clearLawArticles(db: Database.Database): void {
  db.prepare('DELETE FROM law_articles').run();
}

/**
 * Get all unique law names in the corpus.
 */
export function listLawNames(db: Database.Database): string[] {
  return db
    .prepare('SELECT DISTINCT law_name FROM law_articles WHERE is_repealed = 0 ORDER BY law_name')
    .all()
    .map((r) => (r as { law_name: string }).law_name);
}

/**
 * Get total article count across all laws.
 */
export function totalArticleCount(db: Database.Database): number {
  const result = db
    .prepare('SELECT COUNT(*) AS count FROM law_articles WHERE is_repealed = 0')
    .get() as { count: number };
  return result.count;
}
