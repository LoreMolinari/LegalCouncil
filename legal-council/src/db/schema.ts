/**
 * SQL schema definitions: the frozen version-1 base.
 *
 * MIGRATION_SQL (version 1) is frozen history. Its checksum is the hash of its text, so editing it
 * locks out every existing database; the text here is the one recorded by existing databases
 * (builds through e077e8f). This build never executes it: the final migration creates every table
 * it creates, from FINAL_SCHEMA_SQL in final-schema.ts.
 */

export const MIGRATION_VERSION = 1;

/** The single migration that creates the full schema. */
export const MIGRATION_SQL = `
-- ── cases ────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS cases (
    id                      TEXT PRIMARY KEY,
    procedure_type          TEXT NOT NULL CHECK (procedure_type IN ('civil', 'penal')),
    role                    TEXT NOT NULL,
    proceeding_start_date   DATE NOT NULL,
    dossier_finalized       BOOLEAN NOT NULL DEFAULT 0,
    created_at              DATETIME NOT NULL DEFAULT (datetime('now')),
    updated_at              DATETIME NOT NULL DEFAULT (datetime('now'))
);

-- ── documents ────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS documents (
    id              TEXT PRIMARY KEY,
    case_id         TEXT NOT NULL,
    file_path       TEXT NOT NULL,
    side            TEXT NOT NULL CHECK (side IN ('attore', 'convenuto')),
    classification  TEXT NOT NULL CHECK (classification IN ('contract', 'letter', 'claim', 'judgment', 'proof', 'other')),
    size_bytes      INTEGER NOT NULL,
    created_at      DATETIME NOT NULL DEFAULT (datetime('now')),

    CONSTRAINT fk_documents_case
        FOREIGN KEY (case_id) REFERENCES cases(id)
        ON DELETE CASCADE
);

-- ── dossier ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS dossier (
    id              TEXT PRIMARY KEY,
    case_id         TEXT NOT NULL UNIQUE,
    facts           TEXT NOT NULL DEFAULT '',
    issues          TEXT NOT NULL DEFAULT '',
    timeline        TEXT NOT NULL DEFAULT '',
    finalized       BOOLEAN NOT NULL DEFAULT 0,
    created_at      DATETIME NOT NULL DEFAULT (datetime('now')),
    updated_at      DATETIME NOT NULL DEFAULT (datetime('now')),

    CONSTRAINT fk_dossier_case
        FOREIGN KEY (case_id) REFERENCES cases(id)
        ON DELETE CASCADE
);

-- ── runs ─────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS runs (
    id                  TEXT PRIMARY KEY,
    case_id             TEXT NOT NULL,
    procedure_id        TEXT NOT NULL,
    procedure_version   TEXT NOT NULL,
    n_runs              INTEGER NOT NULL DEFAULT 3,
    axes_json           TEXT NOT NULL DEFAULT '{}',
    status              TEXT NOT NULL DEFAULT 'running'
                        CHECK (status IN ('running', 'completed', 'stopped_at_cap')),
    started_at          DATETIME,
    completed_at        DATETIME,
    created_at          DATETIME NOT NULL DEFAULT (datetime('now')),

    CONSTRAINT fk_runs_case
        FOREIGN KEY (case_id) REFERENCES cases(id)
        ON DELETE CASCADE
);

-- ── transcripts ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS transcripts (
    id                TEXT PRIMARY KEY,
    run_id            TEXT NOT NULL,
    sequence_number   INTEGER NOT NULL,
    actor             TEXT NOT NULL,
    act_type          TEXT NOT NULL CHECK (act_type IN ('written', 'oral', 'ruling')),
    content           TEXT NOT NULL,
    is_ai_generated   BOOLEAN NOT NULL DEFAULT 0,
    created_at        DATETIME NOT NULL DEFAULT (datetime('now')),

    CONSTRAINT fk_transcripts_run
        FOREIGN KEY (run_id) REFERENCES runs(id)
        ON DELETE CASCADE
);

-- ── law_articles ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS law_articles (
    id                 TEXT PRIMARY KEY,
    law_name           TEXT NOT NULL,
    article_number     TEXT NOT NULL,
    text               TEXT NOT NULL,
    effective_date     DATE,
    valid_from         DATE,
    valid_to           DATE,
    is_repealed        BOOLEAN NOT NULL DEFAULT 0,
    corpus_version     TEXT NOT NULL DEFAULT 'unversioned'
);

-- ── api_keys ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS api_keys (
    id         TEXT PRIMARY KEY,
    provider   TEXT NOT NULL,
    key_hash   TEXT NOT NULL,
    label      TEXT,
    created_at DATETIME NOT NULL DEFAULT (datetime('now'))
);

-- ── insights ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS insights (
    id                  TEXT PRIMARY KEY,
    case_id             TEXT NOT NULL UNIQUE,
    run_ids             TEXT NOT NULL DEFAULT '[]',
    strengths           TEXT NOT NULL DEFAULT '',
    weaknesses          TEXT NOT NULL DEFAULT '',
    actionable_points   TEXT NOT NULL DEFAULT '[]',
    generated_at        DATETIME NOT NULL DEFAULT (datetime('now')),

    CONSTRAINT fk_insights_case
        FOREIGN KEY (case_id) REFERENCES cases(id)
        ON DELETE CASCADE
);

-- ── Indexes ──────────────────────────────────────────────────────────────────

-- documents: fast lookup by case
CREATE INDEX IF NOT EXISTS idx_documents_case_id ON documents(case_id);

-- dossier: quick finalized check per case
CREATE INDEX IF NOT EXISTS idx_dossier_case_id ON dossier(case_id);

-- runs: fast lookup by case, status queries
CREATE INDEX IF NOT EXISTS idx_runs_case_id ON runs(case_id);
CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);

-- transcripts: ordered retrieval per run
CREATE INDEX IF NOT EXISTS idx_transcripts_run_id ON transcripts(run_id);
CREATE INDEX IF NOT EXISTS idx_transcripts_run_sequence ON transcripts(run_id, sequence_number);

-- law_articles: (law_name, article_number) per spec
CREATE INDEX IF NOT EXISTS idx_law_articles_name_article ON law_articles(law_name, article_number);
CREATE INDEX IF NOT EXISTS idx_law_articles_repealed ON law_articles(is_repealed);

-- api_keys: lookup by provider
CREATE INDEX IF NOT EXISTS idx_api_keys_provider ON api_keys(provider);

-- insights: lookup by case
CREATE INDEX IF NOT EXISTS idx_insights_case_id ON insights(case_id);

-- ── Migration tracking ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS _migrations (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    version     INTEGER NOT NULL UNIQUE,
    applied_at  DATETIME NOT NULL DEFAULT (datetime('now')),
    checksum    TEXT NOT NULL
);
`;

/** Pre-computed SHA-256-like checksum for the migration (content hash). */
export function migrationChecksum(): string {
  // A simple hash of the migration SQL string.
  // In production you'd use crypto.createHash; here we keep it simple.
  let hash = 0;
  const sql = MIGRATION_SQL.replace(/\s+/g, ' ').trim();
  for (let i = 0; i < sql.length; i++) {
    const char = sql.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash |= 0;
  }
  return hash.toString(16);
}
