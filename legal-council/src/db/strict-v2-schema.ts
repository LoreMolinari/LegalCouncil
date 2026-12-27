import type Database from 'better-sqlite3';

// Frozen migration input. Never edit after a database has recorded version 10.
// Prototype strict_* and durable_* data are deliberately neither read nor copied.
export const STRICT_V2_SCHEMA_VERSION = 10;

const TABLES = `
CREATE TABLE strict_v2_roots (
  root_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id),
  protocol_version INTEGER NOT NULL CHECK (protocol_version = 2),
  engine_revision TEXT NOT NULL CHECK (length(engine_revision) > 0),
  launch_origin TEXT NOT NULL CHECK (launch_origin = 'strict_initial_launch'),
  snapshot_bytes BLOB NOT NULL CHECK (typeof(snapshot_bytes) = 'blob'),
  snapshot_sha256 TEXT NOT NULL CHECK (typeof(snapshot_sha256) = 'text' AND length(snapshot_sha256) = 64 AND length(CAST(snapshot_sha256 AS BLOB)) = 64 AND snapshot_sha256 NOT GLOB '*[^0-9a-f]*'),
  full_cap REAL NOT NULL CHECK (full_cap >= 0 AND full_cap < 1.0e100),
  root_revision INTEGER NOT NULL DEFAULT 0 CHECK (root_revision >= 0),
  active_generation INTEGER CHECK (active_generation > 0)
);
CREATE TABLE strict_v2_attempts (
  root_id TEXT NOT NULL REFERENCES strict_v2_roots(root_id),
  generation INTEGER NOT NULL CHECK (generation > 0),
  worker_pid INTEGER NOT NULL CHECK (worker_pid > 0),
  process_identity TEXT NOT NULL CHECK (length(process_identity) > 0),
  handshake_nonce_id TEXT NOT NULL CHECK (length(handshake_nonce_id) > 0),
  state TEXT NOT NULL CHECK (state IN ('active','draining','drained','orphaned')),
  started_at TEXT NOT NULL CHECK (length(started_at) > 0),
  ended_at TEXT,
  CHECK ((state IN ('active','draining') AND ended_at IS NULL) OR
         (state IN ('drained','orphaned') AND ended_at IS NOT NULL AND length(ended_at) > 0)),
  PRIMARY KEY (root_id, generation)
);
CREATE UNIQUE INDEX strict_v2_one_live_attempt ON strict_v2_attempts(root_id)
  WHERE state IN ('active','draining');
CREATE TABLE strict_v2_checkpoints (
  root_id TEXT NOT NULL REFERENCES strict_v2_roots(root_id),
  child_id TEXT NOT NULL REFERENCES runs(id),
  child_revision INTEGER NOT NULL CHECK (child_revision >= 0),
  checkpoint_bytes BLOB NOT NULL CHECK (typeof(checkpoint_bytes) = 'blob'),
  checkpoint_sha256 TEXT NOT NULL CHECK (typeof(checkpoint_sha256) = 'text' AND length(checkpoint_sha256) = 64 AND length(CAST(checkpoint_sha256 AS BLOB)) = 64 AND checkpoint_sha256 NOT GLOB '*[^0-9a-f]*'),
  PRIMARY KEY (root_id, child_id), UNIQUE (child_id)
);
CREATE TABLE strict_v2_journal (
  root_id TEXT NOT NULL REFERENCES strict_v2_roots(root_id),
  root_revision INTEGER NOT NULL CHECK (root_revision > 0),
  protocol_version INTEGER NOT NULL CHECK (protocol_version = 2),
  operation_id TEXT NOT NULL UNIQUE,
  operation_type TEXT NOT NULL CHECK (length(operation_type) > 0),
  generation INTEGER,
  child_id TEXT,
  pre_child_revision INTEGER,
  post_child_revision INTEGER,
  arguments_bytes BLOB NOT NULL CHECK (typeof(arguments_bytes) = 'blob'),
  arguments_sha256 TEXT NOT NULL CHECK (typeof(arguments_sha256) = 'text' AND length(arguments_sha256) = 64 AND length(CAST(arguments_sha256 AS BLOB)) = 64 AND arguments_sha256 NOT GLOB '*[^0-9a-f]*'),
  checkpoint_sha256 TEXT CHECK (checkpoint_sha256 IS NULL OR (typeof(checkpoint_sha256) = 'text' AND length(checkpoint_sha256) = 64 AND length(CAST(checkpoint_sha256 AS BLOB)) = 64 AND checkpoint_sha256 NOT GLOB '*[^0-9a-f]*')),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  PRIMARY KEY (root_id, root_revision),
  FOREIGN KEY (root_id, generation) REFERENCES strict_v2_attempts(root_id, generation),
  FOREIGN KEY (root_id, child_id) REFERENCES strict_v2_checkpoints(root_id, child_id),
  CHECK ((child_id IS NULL AND pre_child_revision IS NULL AND post_child_revision IS NULL AND checkpoint_sha256 IS NULL) OR
    (child_id IS NOT NULL AND pre_child_revision IS NOT NULL AND post_child_revision IS NOT NULL AND pre_child_revision >= 0 AND post_child_revision = pre_child_revision + 1 AND checkpoint_sha256 IS NOT NULL))
);
CREATE TABLE strict_v2_operation_receipts (
  operation_id TEXT PRIMARY KEY NOT NULL REFERENCES strict_v2_journal(operation_id),
  root_id TEXT NOT NULL REFERENCES strict_v2_roots(root_id),
  generation INTEGER,
  kind TEXT NOT NULL CHECK (length(kind) > 0),
  arguments_bytes BLOB NOT NULL CHECK (typeof(arguments_bytes) = 'blob'),
  arguments_sha256 TEXT NOT NULL CHECK (typeof(arguments_sha256) = 'text' AND length(arguments_sha256) = 64 AND length(CAST(arguments_sha256 AS BLOB)) = 64 AND arguments_sha256 NOT GLOB '*[^0-9a-f]*'),
  result_bytes BLOB NOT NULL CHECK (typeof(result_bytes) = 'blob'),
  result_sha256 TEXT NOT NULL CHECK (typeof(result_sha256) = 'text' AND length(result_sha256) = 64 AND length(CAST(result_sha256 AS BLOB)) = 64 AND result_sha256 NOT GLOB '*[^0-9a-f]*'),
  FOREIGN KEY (root_id, generation) REFERENCES strict_v2_attempts(root_id, generation)
);
CREATE TABLE strict_v2_call_receipts (
  call_id TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('dispatch','success','failure')),
  operation_id TEXT NOT NULL UNIQUE REFERENCES strict_v2_operation_receipts(operation_id),
  root_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  child_id TEXT NOT NULL,
  turn_ordinal INTEGER NOT NULL CHECK (turn_ordinal >= 0),
  actor_index INTEGER NOT NULL CHECK (actor_index >= 0),
  receipt_bytes BLOB NOT NULL CHECK (typeof(receipt_bytes) = 'blob'),
  receipt_sha256 TEXT NOT NULL CHECK (typeof(receipt_sha256) = 'text' AND length(receipt_sha256) = 64 AND length(CAST(receipt_sha256 AS BLOB)) = 64 AND receipt_sha256 NOT GLOB '*[^0-9a-f]*'),
  PRIMARY KEY (call_id, phase),
  FOREIGN KEY (root_id, generation) REFERENCES strict_v2_attempts(root_id, generation),
  FOREIGN KEY (root_id, child_id) REFERENCES strict_v2_checkpoints(root_id, child_id)
);
CREATE UNIQUE INDEX strict_v2_call_settlement ON strict_v2_call_receipts(call_id) WHERE phase != 'dispatch';
CREATE UNIQUE INDEX strict_v2_call_actor_dispatch ON strict_v2_call_receipts(child_id, turn_ordinal, actor_index) WHERE phase = 'dispatch';
CREATE TABLE strict_v2_resume_decisions (
  root_id TEXT NOT NULL REFERENCES strict_v2_roots(root_id),
  request_id TEXT NOT NULL,
  approval_bytes BLOB NOT NULL CHECK (typeof(approval_bytes) = 'blob'),
  approval_sha256 TEXT NOT NULL CHECK (typeof(approval_sha256) = 'text' AND length(approval_sha256) = 64 AND length(CAST(approval_sha256 AS BLOB)) = 64 AND approval_sha256 NOT GLOB '*[^0-9a-f]*'),
  decision TEXT NOT NULL CHECK (decision IN ('accepted','rejected')),
  code TEXT NOT NULL CHECK (length(code) > 0),
  receipt_bytes BLOB NOT NULL CHECK (typeof(receipt_bytes) = 'blob'),
  receipt_sha256 TEXT NOT NULL CHECK (typeof(receipt_sha256) = 'text' AND length(receipt_sha256) = 64 AND length(CAST(receipt_sha256 AS BLOB)) = 64 AND receipt_sha256 NOT GLOB '*[^0-9a-f]*'),
  generation INTEGER,
  decided_at TEXT NOT NULL CHECK (length(decided_at) > 0),
  CHECK ((decision = 'accepted' AND generation IS NOT NULL) OR (decision = 'rejected' AND generation IS NULL)),
  PRIMARY KEY (root_id, request_id),
  FOREIGN KEY (root_id, generation) REFERENCES strict_v2_attempts(root_id, generation)
);
`;

// BEFORE INSERT guards also defeat REPLACE with recursive_triggers disabled. The connection
// guard still requires recursive_triggers=ON; external schema/file rewriting is out of scope.
const APPEND_ONLY = ['journal', 'operation_receipts', 'call_receipts', 'resume_decisions'] as const;
const TRIGGERS = APPEND_ONLY.map(
  (suffix) => `
CREATE TRIGGER strict_v2_${suffix}_no_update BEFORE UPDATE ON strict_v2_${suffix}
BEGIN SELECT RAISE(ABORT, 'strict evidence is append-only'); END;
CREATE TRIGGER strict_v2_${suffix}_no_delete BEFORE DELETE ON strict_v2_${suffix}
BEGIN SELECT RAISE(ABORT, 'strict evidence is append-only'); END;
`,
).join('');

const PROTECTION = `
CREATE TRIGGER strict_v2_journal_no_replace BEFORE INSERT ON strict_v2_journal
WHEN EXISTS (SELECT 1 FROM strict_v2_journal WHERE operation_id = NEW.operation_id OR (root_id = NEW.root_id AND root_revision = NEW.root_revision))
BEGIN SELECT RAISE(ABORT, 'strict journal already exists'); END;
CREATE TRIGGER strict_v2_operation_no_replace BEFORE INSERT ON strict_v2_operation_receipts
WHEN EXISTS (SELECT 1 FROM strict_v2_operation_receipts WHERE operation_id = NEW.operation_id)
BEGIN SELECT RAISE(ABORT, 'strict operation already exists'); END;
CREATE TRIGGER strict_v2_call_no_replace BEFORE INSERT ON strict_v2_call_receipts
WHEN EXISTS (SELECT 1 FROM strict_v2_call_receipts WHERE operation_id = NEW.operation_id OR
  (call_id = NEW.call_id AND (phase = NEW.phase OR (phase != 'dispatch' AND NEW.phase != 'dispatch'))) OR
  (phase = 'dispatch' AND NEW.phase = 'dispatch' AND child_id = NEW.child_id AND turn_ordinal = NEW.turn_ordinal AND actor_index = NEW.actor_index))
BEGIN SELECT RAISE(ABORT, 'strict call receipt already exists'); END;
CREATE TRIGGER strict_v2_decision_no_replace BEFORE INSERT ON strict_v2_resume_decisions
WHEN EXISTS (SELECT 1 FROM strict_v2_resume_decisions WHERE root_id = NEW.root_id AND request_id = NEW.request_id)
BEGIN SELECT RAISE(ABORT, 'strict decision already exists'); END;
CREATE TRIGGER strict_v2_attempt_no_delete BEFORE DELETE ON strict_v2_attempts
BEGIN SELECT RAISE(ABORT, 'strict attempt cannot be deleted'); END;
CREATE TRIGGER strict_v2_attempt_no_replace BEFORE INSERT ON strict_v2_attempts
WHEN EXISTS (SELECT 1 FROM strict_v2_attempts WHERE root_id = NEW.root_id AND
 (generation = NEW.generation OR (state IN ('active','draining') AND NEW.state IN ('active','draining'))))
BEGIN SELECT RAISE(ABORT, 'strict attempt already exists'); END;
CREATE TRIGGER strict_v2_attempt_identity_immutable BEFORE UPDATE ON strict_v2_attempts
WHEN NEW.root_id IS NOT OLD.root_id OR NEW.generation IS NOT OLD.generation OR
 NEW.worker_pid IS NOT OLD.worker_pid OR NEW.process_identity IS NOT OLD.process_identity OR
 NEW.handshake_nonce_id IS NOT OLD.handshake_nonce_id OR NEW.started_at IS NOT OLD.started_at OR
 (NEW.state IS NOT OLD.state AND NOT ((OLD.state = 'active' AND NEW.state IN ('draining','orphaned')) OR
 (OLD.state = 'draining' AND NEW.state IN ('drained','orphaned'))))
BEGIN SELECT RAISE(ABORT, 'invalid strict attempt change'); END;
CREATE TRIGGER strict_v2_checkpoint_no_delete BEFORE DELETE ON strict_v2_checkpoints
BEGIN SELECT RAISE(ABORT, 'strict checkpoint cannot be deleted'); END;
CREATE TRIGGER strict_v2_checkpoint_no_replace BEFORE INSERT ON strict_v2_checkpoints
WHEN EXISTS (SELECT 1 FROM strict_v2_checkpoints WHERE child_id = NEW.child_id)
BEGIN SELECT RAISE(ABORT, 'strict checkpoint already exists'); END;
CREATE TRIGGER strict_v2_checkpoint_identity_immutable BEFORE UPDATE ON strict_v2_checkpoints
WHEN NEW.root_id IS NOT OLD.root_id OR NEW.child_id IS NOT OLD.child_id
BEGIN SELECT RAISE(ABORT, 'strict checkpoint identity is immutable'); END;
CREATE TRIGGER strict_v2_root_no_delete BEFORE DELETE ON strict_v2_roots
BEGIN SELECT RAISE(ABORT, 'strict root cannot be deleted'); END;
CREATE TRIGGER strict_v2_root_no_replace BEFORE INSERT ON strict_v2_roots
WHEN EXISTS (SELECT 1 FROM strict_v2_roots WHERE root_id = NEW.root_id)
BEGIN SELECT RAISE(ABORT, 'strict root already exists'); END;
CREATE TRIGGER strict_v2_root_snapshot_immutable BEFORE UPDATE ON strict_v2_roots
WHEN NEW.root_id IS NOT OLD.root_id OR NEW.protocol_version IS NOT OLD.protocol_version OR
 NEW.engine_revision IS NOT OLD.engine_revision OR NEW.launch_origin IS NOT OLD.launch_origin OR
 NEW.snapshot_bytes IS NOT OLD.snapshot_bytes OR NEW.snapshot_sha256 IS NOT OLD.snapshot_sha256 OR NEW.full_cap IS NOT OLD.full_cap
BEGIN SELECT RAISE(ABORT, 'strict snapshot is immutable'); END;
CREATE TRIGGER strict_v2_run_no_delete BEFORE DELETE ON runs
WHEN EXISTS (SELECT 1 FROM strict_v2_roots WHERE root_id = OLD.id) OR
 EXISTS (SELECT 1 FROM strict_v2_checkpoints WHERE child_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'strict run cannot be deleted'); END;
CREATE TRIGGER strict_v2_case_no_delete BEFORE DELETE ON cases
WHEN EXISTS (SELECT 1 FROM runs JOIN strict_v2_roots ON strict_v2_roots.root_id = runs.id WHERE runs.case_id = OLD.id) OR
 EXISTS (SELECT 1 FROM runs JOIN strict_v2_checkpoints ON strict_v2_checkpoints.child_id = runs.id WHERE runs.case_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'strict case cannot be deleted'); END;
`;

export const STRICT_V2_SCHEMA_SQL = TABLES + TRIGGERS + PROTECTION;

/** DDL and its migration record must be committed by the caller in one immediate transaction. */
export function applyStrictV2Schema(db: Database.Database): void {
  if (!db.inTransaction) throw new Error('Strict v2 migration requires a transaction');
  db.exec(STRICT_V2_SCHEMA_SQL);
}
