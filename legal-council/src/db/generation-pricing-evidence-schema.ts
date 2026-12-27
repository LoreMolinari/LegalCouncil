export const GENERATION_PRICING_EVIDENCE_VERSION = 19;

export const GENERATION_PRICING_EVIDENCE_SQL = `
CREATE TABLE strict_v2_generation_pricing_evidence (
  root_id TEXT NOT NULL CHECK (typeof(root_id) = 'text' AND length(root_id) > 0),
  generation INTEGER NOT NULL CHECK (typeof(generation) = 'integer' AND generation > 0 AND generation <= 9007199254740991),
  evidence_bytes BLOB NOT NULL CHECK (typeof(evidence_bytes) = 'blob'),
  evidence_sha256 TEXT NOT NULL CHECK (typeof(evidence_sha256) = 'text' AND length(evidence_sha256) = 64 AND length(CAST(evidence_sha256 AS BLOB)) = 64 AND evidence_sha256 NOT GLOB '*[^0-9a-f]*'),
  PRIMARY KEY (root_id, generation),
  FOREIGN KEY (root_id, generation) REFERENCES strict_v2_attempts(root_id, generation)
);
CREATE TRIGGER strict_v2_generation_pricing_evidence_no_update BEFORE UPDATE ON strict_v2_generation_pricing_evidence
BEGIN SELECT RAISE(ABORT, 'generation pricing evidence is append-only'); END;
CREATE TRIGGER strict_v2_generation_pricing_evidence_no_delete BEFORE DELETE ON strict_v2_generation_pricing_evidence
BEGIN SELECT RAISE(ABORT, 'generation pricing evidence is append-only'); END;
CREATE TRIGGER strict_v2_generation_pricing_evidence_no_replace BEFORE INSERT ON strict_v2_generation_pricing_evidence
WHEN EXISTS (SELECT 1 FROM strict_v2_generation_pricing_evidence
  WHERE root_id = NEW.root_id AND generation = NEW.generation)
BEGIN SELECT RAISE(ABORT, 'generation pricing evidence already exists'); END;
`;
