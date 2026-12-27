/**
 * The final schema (version 8) and the version-9 retirements, as SQL.
 *
 * Fresh installs run FINAL_SCHEMA_SQL and then RETIRE_UNUSED_SCHEMA_SQL; legacy databases are
 * adopted to the same shape (see migrations.ts). Both texts are checksummed, so editing either is
 * a new migration version, never an edit.
 */

export const FINAL_SCHEMA_VERSION = 8;

export const MIGRATIONS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS _migrations (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    version     INTEGER NOT NULL UNIQUE,
    applied_at  DATETIME NOT NULL DEFAULT (datetime('now')),
    checksum    TEXT NOT NULL
);
`;

/**
 * Column definitions of `runs`. Shared by the fresh-install DDL and by the legacy adoption rebuild,
 * so both produce the same table.
 */
export const RUNS_TABLE_BODY = `
    id                  TEXT PRIMARY KEY,
    case_id             TEXT NOT NULL,
    procedure_id        TEXT NOT NULL DEFAULT '',
    procedure_version   TEXT NOT NULL DEFAULT '',
    n_runs              INTEGER NOT NULL DEFAULT 3,
    axes_json           TEXT NOT NULL DEFAULT '{}',
    status              TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'running', 'completed', 'stopped_at_cap', 'stopped', 'errored')),
    started_at          DATETIME,
    completed_at        DATETIME,
    created_at          DATETIME NOT NULL DEFAULT (datetime('now')),
    profile_json        TEXT NOT NULL DEFAULT '{}',
    cost_estimate_usd   REAL NOT NULL DEFAULT 0,
    cost_cap_usd        REAL NOT NULL DEFAULT 0,
    error_message       TEXT,
    -- Simulated sub-runs (<parent>-<n>) reference their parent; they hold the transcript rows.
    parent_run_id       TEXT REFERENCES runs(id) ON DELETE CASCADE,
    owner_pid           INTEGER,
    heartbeat_at        TEXT,

    CONSTRAINT fk_runs_case
        FOREIGN KEY (case_id) REFERENCES cases(id)
        ON DELETE CASCADE
`;

/**
 * Column definitions of `documents`; shared like RUNS_TABLE_BODY, so a legacy rebuild
 * produces the same CHECK list as a fresh install.
 */
export const DOCUMENTS_TABLE_BODY = `
    id              TEXT PRIMARY KEY,
    case_id         TEXT NOT NULL,
    file_path       TEXT NOT NULL,
    side            TEXT NOT NULL CHECK (side IN ('attore', 'convenuto')),
    classification  TEXT NOT NULL CHECK (classification IN ('claim', 'defense', 'evidence', 'submission', 'testimony', 'other')),
    size_bytes      INTEGER NOT NULL,
    created_at      DATETIME NOT NULL DEFAULT (datetime('now')),

    CONSTRAINT fk_documents_case
        FOREIGN KEY (case_id) REFERENCES cases(id)
        ON DELETE CASCADE
`;

/** Column definitions of `transcripts`; shared like RUNS_TABLE_BODY. */
export const TRANSCRIPTS_TABLE_BODY = `
    id                TEXT PRIMARY KEY,
    run_id            TEXT NOT NULL,
    sequence_number   INTEGER NOT NULL,
    actor             TEXT NOT NULL,
    act_type          TEXT NOT NULL CHECK (act_type IN ('written', 'oral', 'ruling')),
    content           TEXT NOT NULL,
    is_ai_generated   BOOLEAN NOT NULL DEFAULT 0,
    phase_id          TEXT NOT NULL DEFAULT '',
    turn_act          TEXT NOT NULL DEFAULT '',
    timestamp         TEXT NOT NULL DEFAULT '',
    created_at        DATETIME NOT NULL DEFAULT (datetime('now')),

    CONSTRAINT fk_transcripts_run
        FOREIGN KEY (run_id) REFERENCES runs(id)
        ON DELETE CASCADE
`;

/**
 * The complete schema of a fresh install. Every statement is IF NOT EXISTS, so running it against
 * a database that already has a table leaves that table alone (legacy adoption relies on this).
 */
export const FINAL_SCHEMA_SQL = `
${MIGRATIONS_TABLE_SQL}

CREATE TABLE IF NOT EXISTS cases (
    id                      TEXT PRIMARY KEY,
    procedure_type          TEXT NOT NULL CHECK (procedure_type IN ('civil', 'penal')),
    role                    TEXT NOT NULL,
    proceeding_start_date   DATE NOT NULL,
    dossier_finalized       BOOLEAN NOT NULL DEFAULT 0,
    created_at              DATETIME NOT NULL DEFAULT (datetime('now')),
    updated_at              DATETIME NOT NULL DEFAULT (datetime('now')),
    name                    TEXT
);

CREATE TABLE IF NOT EXISTS documents (${DOCUMENTS_TABLE_BODY});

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

CREATE TABLE IF NOT EXISTS runs (${RUNS_TABLE_BODY});

CREATE TABLE IF NOT EXISTS transcripts (${TRANSCRIPTS_TABLE_BODY});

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

CREATE TABLE IF NOT EXISTS api_keys (
    id         TEXT PRIMARY KEY,
    provider   TEXT NOT NULL,
    key_hash   TEXT NOT NULL,
    label      TEXT,
    created_at DATETIME NOT NULL DEFAULT (datetime('now'))
);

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

-- Shared key/value state: disclaimer acceptance and CLI configuration.
CREATE TABLE IF NOT EXISTS app_state (
    key         TEXT PRIMARY KEY,
    value       TEXT NOT NULL,
    updated_at  DATETIME NOT NULL DEFAULT (datetime('now'))
);

-- One outcome per simulated run (run_id = '<parent>-<n>' for sub-runs).
CREATE TABLE IF NOT EXISTS run_outcomes (
    id                  TEXT PRIMARY KEY,
    run_id              TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    procedure_id        TEXT NOT NULL DEFAULT '',
    fatti               TEXT NOT NULL DEFAULT '',
    diritto             TEXT NOT NULL DEFAULT '',
    motivazione         TEXT NOT NULL DEFAULT '',
    dispositivo         TEXT NOT NULL DEFAULT '',
    normalized_outcome  TEXT NOT NULL DEFAULT 'not_applicable',
    penal_outcome_json  TEXT,
    total_spend_usd     REAL NOT NULL DEFAULT 0,
    generated_at        DATETIME NOT NULL DEFAULT (datetime('now'))
);

-- Engine spend per model call (written by the engine's cost tracker). No foreign key.
CREATE TABLE IF NOT EXISTS cost_events (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    timestamp TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    cost_usd REAL NOT NULL,
    input_tokens INTEGER,
    output_tokens INTEGER,
    total_tokens INTEGER
);

CREATE INDEX IF NOT EXISTS idx_documents_case_id ON documents(case_id);
CREATE INDEX IF NOT EXISTS idx_dossier_case_id ON dossier(case_id);
CREATE INDEX IF NOT EXISTS idx_runs_case_id ON runs(case_id);
CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);
CREATE INDEX IF NOT EXISTS idx_runs_parent ON runs(parent_run_id);
CREATE INDEX IF NOT EXISTS idx_transcripts_run_id ON transcripts(run_id);
CREATE INDEX IF NOT EXISTS idx_transcripts_run_sequence ON transcripts(run_id, sequence_number);
CREATE INDEX IF NOT EXISTS idx_law_articles_name_article ON law_articles(law_name, article_number);
CREATE INDEX IF NOT EXISTS idx_law_articles_repealed ON law_articles(is_repealed);
CREATE INDEX IF NOT EXISTS idx_api_keys_provider ON api_keys(provider);
CREATE INDEX IF NOT EXISTS idx_insights_case_id ON insights(case_id);
CREATE INDEX IF NOT EXISTS idx_run_outcomes_run_id ON run_outcomes(run_id);
CREATE INDEX IF NOT EXISTS idx_cost_events_run ON cost_events(run_id, timestamp);
`;

/**
 * Version 9: retired columns and duplicate keys. Applied after FINAL_SCHEMA_SQL on fresh installs and
 * on adopted databases alike. Static SQL, so its checksum is the hash of exactly what runs.
 *
 * - `cases.dossier_finalized` was a hand-kept copy of `dossier.finalized`; the dossier row is the
 *   one fact, and cases read it through a derived column (see db/cases.ts).
 * - `api_keys` holds one record per provider. Duplicates (possible before the unique index) are
 *   reduced to the newest record, and the unique index makes a second one impossible.
 *
 * Kept on purpose, with no migration: the legacy tables `sentenze`, `config`
 * and `disclaimer` (no code reads or writes them; dropping them would discard user rows, so removal
 * is a manual decision). Pinned by the legacy-adoption test in tests/db/migrations.test.ts.
 * `law_articles` stays (`lc corpus` storage).
 */
export const RETIRE_UNUSED_SCHEMA_SQL = `
ALTER TABLE cases DROP COLUMN dossier_finalized;

DELETE FROM api_keys WHERE rowid IN (
    SELECT rowid FROM (
        SELECT rowid,
               ROW_NUMBER() OVER (PARTITION BY provider ORDER BY created_at DESC, rowid DESC) AS newest_rank
        FROM api_keys
    ) WHERE newest_rank > 1
);
DROP INDEX IF EXISTS idx_api_keys_provider;
CREATE UNIQUE INDEX idx_api_keys_provider ON api_keys(provider);
`;
