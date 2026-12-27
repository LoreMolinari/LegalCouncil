import type Database from 'better-sqlite3';

export const DOCUMENT_SIDES_VERSION = 11;

export const DOCUMENT_SIDES_SQL = `
CREATE TABLE documents__v11 (
    id              TEXT PRIMARY KEY,
    case_id         TEXT NOT NULL,
    file_path       TEXT NOT NULL,
    side            TEXT NOT NULL CHECK (side IN ('attore', 'convenuto', 'difesa', 'pm', 'parte_civile', 'sistema')),
    classification  TEXT NOT NULL CHECK (classification IN ('claim', 'defense', 'evidence', 'submission', 'testimony', 'other')),
    size_bytes      INTEGER NOT NULL,
    created_at      DATETIME NOT NULL DEFAULT (datetime('now')),
    CONSTRAINT fk_documents_case
        FOREIGN KEY (case_id) REFERENCES cases(id)
        ON DELETE CASCADE
);
INSERT INTO documents__v11 (id, case_id, file_path, side, classification, size_bytes, created_at)
    SELECT id, case_id, file_path, side, classification, size_bytes, created_at FROM documents;
DROP TABLE documents;
ALTER TABLE documents__v11 RENAME TO documents;
`;

export function migrateDocumentSides(db: Database.Database): void {
  const objects = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE tbl_name = 'documents' AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY type, name",
    )
    .all() as Array<{ sql: string }>;
  db.exec(DOCUMENT_SIDES_SQL);
  for (const object of objects) db.exec(object.sql);
}
