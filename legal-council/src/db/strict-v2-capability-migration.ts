import { createHash } from 'node:crypto';
import { strictSchemaTables } from './strict-isolation-schema.js';

export const STRICT_V2_CAPABILITY_VERSION = 17;

export const STRICT_V2_CAPABILITY_SQL = `
CREATE TABLE strict_v2_spawn_capabilities (
  root_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (typeof(generation) = 'integer' AND generation > 0),
  capability_sha256 TEXT NOT NULL CHECK (length(capability_sha256) = 64 AND capability_sha256 NOT GLOB '*[^0-9a-f]*'),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  PRIMARY KEY (root_id, generation),
  UNIQUE (capability_sha256),
  FOREIGN KEY (root_id, generation) REFERENCES strict_v2_attempts(root_id, generation)
);
CREATE TRIGGER strict_v2_spawn_capability_no_update BEFORE UPDATE ON strict_v2_spawn_capabilities
BEGIN SELECT RAISE(ABORT, 'strict v2 spawn capability is append-only'); END;
CREATE TRIGGER strict_v2_spawn_capability_no_delete BEFORE DELETE ON strict_v2_spawn_capabilities
BEGIN SELECT RAISE(ABORT, 'strict v2 spawn capability is append-only'); END;
CREATE TRIGGER strict_v2_spawn_capability_no_replace BEFORE INSERT ON strict_v2_spawn_capabilities
WHEN EXISTS (SELECT 1 FROM strict_v2_spawn_capabilities
  WHERE (root_id = NEW.root_id AND generation = NEW.generation)
     OR capability_sha256 = NEW.capability_sha256)
BEGIN SELECT RAISE(ABORT, 'strict v2 spawn capability already exists'); END;

CREATE TABLE strict_v2_spawn_capability_bindings (
  root_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (typeof(generation) = 'integer' AND generation > 0),
  worker_pid INTEGER NOT NULL CHECK (typeof(worker_pid) = 'integer' AND worker_pid > 0 AND worker_pid <= 9007199254740991),
  process_identity TEXT NOT NULL CHECK (length(process_identity) > 0),
  bound_at TEXT NOT NULL CHECK (length(bound_at) > 0),
  PRIMARY KEY (root_id, generation),
  FOREIGN KEY (root_id, generation) REFERENCES strict_v2_spawn_capabilities(root_id, generation)
);
CREATE TRIGGER strict_v2_spawn_capability_binding_no_update BEFORE UPDATE ON strict_v2_spawn_capability_bindings
BEGIN SELECT RAISE(ABORT, 'strict v2 spawn capability binding is append-only'); END;
CREATE TRIGGER strict_v2_spawn_capability_binding_no_delete BEFORE DELETE ON strict_v2_spawn_capability_bindings
BEGIN SELECT RAISE(ABORT, 'strict v2 spawn capability binding is append-only'); END;
CREATE TRIGGER strict_v2_spawn_capability_binding_no_replace BEFORE INSERT ON strict_v2_spawn_capability_bindings
WHEN EXISTS (SELECT 1 FROM strict_v2_spawn_capability_bindings
  WHERE root_id = NEW.root_id AND generation = NEW.generation)
BEGIN SELECT RAISE(ABORT, 'strict v2 spawn capability binding already exists'); END;
`;

export const STRICT_V2_CAPABILITY_CHECKSUM = createHash('sha256')
  .update(STRICT_V2_CAPABILITY_SQL)
  .digest('hex')
  .slice(0, 16);

export const STRICT_V2_CAPABILITY_TABLES: readonly { name: string; sql: string }[] =
  strictSchemaTables(STRICT_V2_CAPABILITY_SQL);
export const STRICT_V2_CAPABILITY_PROTECTIONS = [
  ...STRICT_V2_CAPABILITY_SQL.matchAll(/CREATE TRIGGER (\w+)[\s\S]*?\bEND;/g),
].map((match) => ({ name: match[1], sql: match[0].slice(0, -1) }));
