/**
 * Proposed strict protocol v1 storage, NOT a registered production migration. The caller owns
 * the transaction and its migration record. Names must be unused; collisions are errors.
 *
 * Hashes are lowercase hexadecimal SHA-256 of the canonical UTF-8 payload, but SQL checks only
 * their representation and JSON syntax. A future writer/reader must define canonicalization,
 * verify hashes, validate payloads and their IDs/versions/revisions, and reject secrets. Run
 * hierarchy, lease fencing, legal state transitions, request idempotency and atomic publication
 * also require a future adapter; these tables alone do not implement the strict contract. Ordinary
 * uniqueness alone is not append-only. Triggers protect call identity and immutable receipts,
 * including against INSERT OR REPLACE and cascaded deletes. Consequently a run containing calls
 * cannot be deleted without an explicit future retention/deletion design. Timestamps are nonempty
 * text, not validated clock values; generation monotonicity is not enforced.
 *
 * Each call has a dispatch receipt and at most one settlement receipt. Each stores the canonical
 * original write and action, the exact returned checkpoint and transcript, and the cost-event
 * timestamp, with hashes. Cost identities equal callId. The adapter verifies canonical bytes,
 * hashes, payload equality and linked publication. The trusted semantic validator remains
 * responsible for cross-row history and redaction.
 * SQL alone does not guarantee every call or settlement has its receipt.
 *
 * Activation blocker: validate synchronous=FULL on EVERY writing connection, including after
 * reconnect, and prove the power-loss durability assumptions for the actual journal, filesystem
 * and deployment. Dispatch must be durable before external calls. Do not change global connection
 * settings here; the schema and transaction tests do not prove power-loss safety.
 */
export const STRICT_SCHEMA_V1_SQL = `
CREATE TABLE strict_runs (
  root_id TEXT NOT NULL PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  protocol_version INTEGER NOT NULL CHECK (typeof(protocol_version) = 'integer' AND protocol_version = 1),
  snapshot_json TEXT NOT NULL CHECK (typeof(snapshot_json) = 'text' AND json_valid(snapshot_json)),
  snapshot_sha256 TEXT NOT NULL CHECK (typeof(snapshot_sha256) = 'text' AND length(snapshot_sha256) = 64 AND length(CAST(snapshot_sha256 AS BLOB)) = 64 AND snapshot_sha256 NOT GLOB '*[^0-9a-f]*'),
  protocol_revision INTEGER NOT NULL CHECK (typeof(protocol_revision) = 'integer' AND protocol_revision >= 0)
);

CREATE TABLE strict_attempts (
  root_id TEXT NOT NULL REFERENCES strict_runs(root_id) ON DELETE CASCADE,
  generation INTEGER NOT NULL CHECK (typeof(generation) = 'integer' AND generation > 0),
  owner_pid INTEGER NOT NULL CHECK (typeof(owner_pid) = 'integer' AND owner_pid > 0),
  state TEXT NOT NULL CHECK (state IN ('active', 'drained', 'orphaned')),
  started_at TEXT NOT NULL CHECK (length(started_at) > 0),
  ended_at TEXT CHECK (ended_at IS NULL OR length(ended_at) > 0),
  CHECK ((state = 'active' AND ended_at IS NULL) OR (state IN ('drained', 'orphaned') AND ended_at IS NOT NULL)),
  PRIMARY KEY (root_id, generation)
);
CREATE UNIQUE INDEX strict_attempts_one_active ON strict_attempts(root_id) WHERE state = 'active';

CREATE TABLE strict_checkpoints (
  child_id TEXT NOT NULL PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  root_id TEXT NOT NULL REFERENCES strict_runs(root_id) ON DELETE CASCADE,
  protocol_version INTEGER NOT NULL CHECK (typeof(protocol_version) = 'integer' AND protocol_version = 1),
  revision INTEGER NOT NULL CHECK (typeof(revision) = 'integer' AND revision > 0),
  checkpoint_json TEXT NOT NULL CHECK (typeof(checkpoint_json) = 'text' AND json_valid(checkpoint_json)),
  checkpoint_sha256 TEXT NOT NULL CHECK (typeof(checkpoint_sha256) = 'text' AND length(checkpoint_sha256) = 64 AND length(CAST(checkpoint_sha256 AS BLOB)) = 64 AND checkpoint_sha256 NOT GLOB '*[^0-9a-f]*'),
  UNIQUE (child_id, root_id)
);
CREATE INDEX strict_checkpoints_root ON strict_checkpoints(root_id);

CREATE TABLE strict_calls (
  call_id TEXT NOT NULL PRIMARY KEY,
  root_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (typeof(generation) = 'integer' AND generation > 0),
  child_id TEXT NOT NULL,
  turn_ordinal INTEGER NOT NULL CHECK (typeof(turn_ordinal) = 'integer' AND turn_ordinal >= 0),
  actor_index INTEGER NOT NULL CHECK (typeof(actor_index) = 'integer' AND actor_index >= 0),
  state TEXT NOT NULL CHECK (state IN ('dispatched', 'committed', 'uncertain')),
  FOREIGN KEY (root_id, generation) REFERENCES strict_attempts(root_id, generation) ON DELETE CASCADE,
  FOREIGN KEY (child_id, root_id) REFERENCES strict_checkpoints(child_id, root_id) ON DELETE CASCADE,
  UNIQUE (child_id, turn_ordinal, actor_index)
);
CREATE INDEX strict_calls_attempt ON strict_calls(root_id, generation);
CREATE INDEX strict_calls_child_root ON strict_calls(child_id, root_id);

CREATE TRIGGER strict_calls_no_replace BEFORE INSERT ON strict_calls
WHEN EXISTS (SELECT 1 FROM strict_calls WHERE call_id = NEW.call_id OR
  (child_id = NEW.child_id AND turn_ordinal = NEW.turn_ordinal AND actor_index = NEW.actor_index))
BEGIN SELECT RAISE(ABORT, 'strict call identity already exists'); END;
CREATE TRIGGER strict_calls_no_delete BEFORE DELETE ON strict_calls
BEGIN SELECT RAISE(ABORT, 'strict calls are immutable'); END;
CREATE TRIGGER strict_calls_identity_immutable BEFORE UPDATE ON strict_calls
WHEN NEW.call_id IS NOT OLD.call_id OR NEW.root_id IS NOT OLD.root_id OR
  NEW.generation IS NOT OLD.generation OR NEW.child_id IS NOT OLD.child_id OR
  NEW.turn_ordinal IS NOT OLD.turn_ordinal OR NEW.actor_index IS NOT OLD.actor_index
BEGIN SELECT RAISE(ABORT, 'strict call identity is immutable'); END;

CREATE TRIGGER strict_calls_state_forward BEFORE UPDATE OF state ON strict_calls
WHEN NEW.state IS NOT OLD.state AND
  (OLD.state != 'dispatched' OR NEW.state NOT IN ('committed', 'uncertain'))
BEGIN SELECT RAISE(ABORT, 'invalid strict call state transition'); END;

CREATE TABLE strict_call_receipts (
  call_id TEXT NOT NULL REFERENCES strict_calls(call_id) ON DELETE CASCADE,
  operation TEXT NOT NULL CHECK (operation IN ('dispatch', 'success', 'failure')),
  payload_json TEXT NOT NULL CHECK (typeof(payload_json) = 'text' AND json_valid(payload_json) AND json_type(payload_json) = 'object'),
  payload_sha256 TEXT NOT NULL CHECK (typeof(payload_sha256) = 'text' AND length(payload_sha256) = 64 AND length(CAST(payload_sha256 AS BLOB)) = 64 AND payload_sha256 NOT GLOB '*[^0-9a-f]*'),
  checkpoint_json TEXT NOT NULL CHECK (typeof(checkpoint_json) = 'text' AND json_valid(checkpoint_json) AND json_type(checkpoint_json) = 'object'),
  checkpoint_sha256 TEXT NOT NULL CHECK (typeof(checkpoint_sha256) = 'text' AND length(checkpoint_sha256) = 64 AND length(CAST(checkpoint_sha256 AS BLOB)) = 64 AND checkpoint_sha256 NOT GLOB '*[^0-9a-f]*'),
  transcript_json TEXT NOT NULL CHECK (typeof(transcript_json) = 'text' AND json_valid(transcript_json) AND json_type(transcript_json) IN ('object', 'null')),
  transcript_sha256 TEXT NOT NULL CHECK (typeof(transcript_sha256) = 'text' AND length(transcript_sha256) = 64 AND length(CAST(transcript_sha256 AS BLOB)) = 64 AND transcript_sha256 NOT GLOB '*[^0-9a-f]*'),
  cost_timestamp_json TEXT NOT NULL CHECK (typeof(cost_timestamp_json) = 'text' AND json_valid(cost_timestamp_json) AND json_type(cost_timestamp_json) IN ('text', 'null')),
  cost_timestamp_sha256 TEXT NOT NULL CHECK (typeof(cost_timestamp_sha256) = 'text' AND length(cost_timestamp_sha256) = 64 AND length(CAST(cost_timestamp_sha256 AS BLOB)) = 64 AND cost_timestamp_sha256 NOT GLOB '*[^0-9a-f]*'),
  cost_event_id TEXT UNIQUE REFERENCES cost_events(id),
  PRIMARY KEY (call_id, operation),
  CHECK (cost_event_id IS NULL OR cost_event_id = call_id),
  CHECK ((cost_event_id IS NULL AND json_type(cost_timestamp_json) = 'null') OR
    (cost_event_id IS NOT NULL AND json_type(cost_timestamp_json) = 'text')),
  CHECK (operation = 'success' OR json_type(transcript_json) = 'null'),
  CHECK (operation != 'dispatch' OR cost_event_id IS NULL)
);
CREATE UNIQUE INDEX strict_call_one_settlement ON strict_call_receipts(call_id) WHERE operation IN ('success', 'failure');
CREATE TRIGGER strict_receipts_no_replace BEFORE INSERT ON strict_call_receipts
WHEN EXISTS (SELECT 1 FROM strict_call_receipts WHERE call_id = NEW.call_id AND
  (operation = NEW.operation OR (operation != 'dispatch' AND NEW.operation != 'dispatch')))
BEGIN SELECT RAISE(ABORT, 'strict receipt already exists'); END;
CREATE TRIGGER strict_receipts_no_update BEFORE UPDATE ON strict_call_receipts
BEGIN SELECT RAISE(ABORT, 'strict receipts are immutable'); END;
CREATE TRIGGER strict_receipts_no_delete BEFORE DELETE ON strict_call_receipts
BEGIN SELECT RAISE(ABORT, 'strict receipts are immutable'); END;

CREATE TABLE strict_resume_requests (
  root_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  approval_sha256 TEXT NOT NULL CHECK (typeof(approval_sha256) = 'text' AND length(approval_sha256) = 64 AND length(CAST(approval_sha256 AS BLOB)) = 64 AND approval_sha256 NOT GLOB '*[^0-9a-f]*'),
  generation INTEGER NOT NULL CHECK (typeof(generation) = 'integer' AND generation > 0),
  accepted_at TEXT NOT NULL CHECK (length(accepted_at) > 0),
  PRIMARY KEY (root_id, request_id),
  FOREIGN KEY (root_id, generation) REFERENCES strict_attempts(root_id, generation) ON DELETE CASCADE
);
CREATE INDEX strict_resume_requests_attempt ON strict_resume_requests(root_id, generation);
`;
