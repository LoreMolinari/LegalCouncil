/**
 * Corpus subcommand — manage the Italian law article corpus.
 */

import type { Command } from 'commander';
import { openDb, closeDb } from '../db/connection.js';
import { emitEvent, outputMode, printDocument, printLines } from './output.js';
import { fail } from './fail.js';
import { escapeControl } from './format.js';
import { MAX_CORPUS_SOURCE_BYTES, readFileBounded } from './bounded-read.js';
import {
  corpusRows,
  getCorpusStatus,
  loadDemoCorpus,
  parseCorpusSource,
  storeCorpusArticles,
  type CorpusSource,
} from '../services/corpus.js';

export function registerCorpusCommands(program: Command): void {
  const corpusCmd = program.command('corpus');
  corpusCmd.description('Manage the Italian law article corpus');

  // ─── corpus build ──────────────────────────────────────────────────────

  corpusCmd
    .command('build <source>')
    .description('Build or update the corpus from a YAML/JSON source file')
    // Not `--version`: the program-level version flag would swallow it.
    .option('--corpus-version <tag>', 'Corpus version tag stored on the imported articles')
    .option('--dry-run', 'Show what would be imported')
    .option('--clear', 'Clear existing corpus before importing')
    .action(
      (source: string, options: { corpusVersion?: string; dryRun?: boolean; clear?: boolean }) => {
        const mode = outputMode(program);
        const db = openDb();
        try {
          let rawData: string;
          try {
            rawData = readFileBounded(source, MAX_CORPUS_SOURCE_BYTES, 'Corpus source').toString(
              'utf-8',
            );
          } catch (err: unknown) {
            fail(
              mode,
              new Error(
                `Failed to read source: ${err instanceof Error ? err.message : String(err)}`,
              ),
            );
          }
          let corpus: CorpusSource;
          try {
            corpus = parseCorpusSource(rawData);
          } catch (err: unknown) {
            fail(mode, err);
          }

          const imported = corpus.articles.length;
          const lawName = escapeControl(corpus.lawName);
          const corpusVersion =
            options.corpusVersion || `corpus_${new Date().toISOString().slice(0, 10)}`;

          if (options.dryRun) {
            printLines(mode, [
              ...(options.clear ? ['[dry-run] Would clear existing corpus'] : []),
              ...corpus.articles.map(
                (article) =>
                  `  ${lawName} art. ${escapeControl(article.number)}: ${escapeControl(article.text).slice(0, 80)}…`,
              ),
              `\n[dry-run] Would import ${imported} articles from "${lawName}"`,
            ]);
          } else {
            // The clear and the import commit together: a failed import keeps the old corpus.
            storeCorpusArticles(db, corpusRows(corpus, corpusVersion), options.clear === true);
            printLines(mode, [
              `Corpus update complete: ${imported} articles from "${lawName}"`,
              ...(options.corpusVersion
                ? [`  Version: ${escapeControl(options.corpusVersion)}`]
                : []),
            ]);
          }

          emitEvent(mode, 'corpus_built', {
            source,
            imported,
            version: corpusVersion,
            law_name: corpus.lawName,
          });
        } finally {
          closeDb();
        }
      },
    );

  // ─── corpus status ─────────────────────────────────────────────────────

  corpusCmd
    .command('status')
    .description('Show corpus version and statistics')
    .option('--json', 'Output as JSON')
    .action((options: { json?: boolean }) => {
      const mode = outputMode(program, { json: options.json });
      const db = openDb();
      try {
        const { total_articles: totalArticles, laws } = getCorpusStatus(db);

        printDocument(mode, { total_articles: totalArticles, laws });
        printLines(mode, [
          '┌ Corpus Status ──────────────────────────────────────',
          `\n  Total articles: ${totalArticles}\n`,
          '  Laws in corpus:',
          ...laws.sort().map((law) => `    ${escapeControl(law)}`),
          '\n└─────────────────────────────────────────────────────────',
        ]);
        emitEvent(mode, 'corpus_status', {
          total_articles: totalArticles,
          law_count: laws.length,
        });
      } finally {
        closeDb();
      }
    });

  // ─── corpus demo ──────────────────────────────────────────────────────

  corpusCmd
    .command('demo')
    .description('Load demo corpus (civil + penal articles for testing)')
    .option('--clear', 'Clear existing corpus before loading demo')
    .action((options: { clear?: boolean }) => {
      const db = openDb();
      const mode = outputMode(program);

      try {
        // The clear commits with the load, so a failed load keeps the previous corpus.
        if (options.clear) emitEvent(mode, 'corpus_demo_clear', {});
        const loaded = loadDemoCorpus(db, options.clear === true);
        const totalImported = loaded.reduce((total, corpus) => total + corpus.count, 0);
        for (const corpus of loaded) {
          printLines(mode, [`  ✅ ${escapeControl(corpus.law_name)}: ${corpus.count} articles`]);
          emitEvent(mode, 'corpus_demo_imported', {
            law_name: corpus.law_name,
            count: corpus.count,
          });
        }

        printLines(mode, [`\n  Demo corpus loaded: ${totalImported} total articles`]);
        emitEvent(mode, 'corpus_demo_complete', { total_articles: totalImported });
      } finally {
        closeDb();
      }
    });
}
