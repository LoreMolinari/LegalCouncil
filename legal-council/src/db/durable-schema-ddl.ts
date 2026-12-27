// Proposed durable schema DDL, executed together by applyDurableSchema.
export const DURABLE_SCHEMA_DDL = `
    CREATE TABLE durable_roots (
      root_run_id TEXT NOT NULL PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
      snapshot_json TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (typeof(revision) = 'integer' AND revision >= 0),
      epoch INTEGER NOT NULL CHECK (typeof(epoch) = 'integer' AND epoch >= 1),
      owner_id TEXT,
      owner_pid INTEGER,
      quiesced INTEGER NOT NULL DEFAULT 0 CHECK (typeof(quiesced) = 'integer' AND quiesced IN (0, 1))
    );

    CREATE TABLE durable_children (
      child_run_id TEXT NOT NULL PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
      root_run_id TEXT NOT NULL REFERENCES durable_roots(root_run_id) ON DELETE CASCADE,
      checkpoint_json TEXT NOT NULL,
      terminal_json TEXT,
      UNIQUE (child_run_id, root_run_id)
    );

    -- Private canonical call history. turn_ordinal is the checkpoint's turnsTaken counter;
    -- turn_index is the original procedure index (not the filtered cursor).
    CREATE TABLE durable_actor_history (
      attempt_id TEXT NOT NULL PRIMARY KEY,
      cost_event_id TEXT NOT NULL UNIQUE,
      root_run_id TEXT NOT NULL REFERENCES durable_roots(root_run_id) ON DELETE CASCADE,
      child_run_id TEXT NOT NULL,
      turn_ordinal INTEGER NOT NULL CHECK (typeof(turn_ordinal) = 'integer' AND turn_ordinal >= 0),
      phase_index INTEGER NOT NULL CHECK (typeof(phase_index) = 'integer' AND phase_index >= 0),
      phase_id TEXT NOT NULL,
      turn_index INTEGER NOT NULL CHECK (typeof(turn_index) = 'integer' AND turn_index >= 0),
      round_index INTEGER CHECK (round_index IS NULL OR (typeof(round_index) = 'integer' AND round_index >= 0)),
      turn_act TEXT NOT NULL,
      actor_index INTEGER NOT NULL CHECK (typeof(actor_index) = 'integer' AND actor_index >= 0),
      visible INTEGER NOT NULL CHECK (typeof(visible) = 'integer' AND visible IN (0, 1)),
      attempt_json TEXT NOT NULL,
      FOREIGN KEY (child_run_id, root_run_id) REFERENCES durable_children(child_run_id, root_run_id) ON DELETE CASCADE,
      UNIQUE (child_run_id, turn_ordinal, actor_index)
    );

    -- Reject REPLACE as well as ordinary duplicate inserts, even with recursive triggers off.
    CREATE TRIGGER durable_actor_history_no_replace BEFORE INSERT ON durable_actor_history
      WHEN EXISTS (SELECT 1 FROM durable_actor_history
        WHERE attempt_id = NEW.attempt_id OR cost_event_id = NEW.cost_event_id OR
          (child_run_id = NEW.child_run_id AND turn_ordinal = NEW.turn_ordinal AND actor_index = NEW.actor_index))
      BEGIN SELECT RAISE(ABORT, 'UNIQUE constraint failed: durable_actor_history'); END;
    -- History is inserted, never updated. Deletion follows the owning run's lifecycle.
    CREATE TRIGGER durable_actor_history_no_update BEFORE UPDATE ON durable_actor_history
      BEGIN SELECT RAISE(ABORT, 'durable actor history is immutable'); END;
    CREATE TRIGGER durable_actor_history_no_delete BEFORE DELETE ON durable_actor_history
      WHEN EXISTS (SELECT 1 FROM durable_roots WHERE root_run_id = OLD.root_run_id)
       AND EXISTS (SELECT 1 FROM durable_children WHERE child_run_id = OLD.child_run_id)
      BEGIN SELECT RAISE(ABORT, 'durable actor history is append-only'); END;
    CREATE INDEX idx_durable_actor_history_root ON durable_actor_history(root_run_id, child_run_id);

    -- The primary key provides the root lookup; request IDs are unique only within a root.
    CREATE TABLE durable_resume_requests (
      root_run_id TEXT NOT NULL REFERENCES durable_roots(root_run_id) ON DELETE CASCADE,
      request_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      epoch INTEGER NOT NULL CHECK (typeof(epoch) = 'integer' AND epoch >= 1),
      PRIMARY KEY (root_run_id, request_id)
    );

    -- Supports finding or deleting all checkpoints for a root.
    CREATE INDEX idx_durable_children_root ON durable_children(root_run_id);
  `;
