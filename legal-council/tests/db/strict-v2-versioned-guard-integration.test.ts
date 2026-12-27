import { describe, expect, it } from 'vitest';
import { assertAdmissionSchema } from '../../src/db/strict-v2-admission-schema.js';
import { observeStrictV2DeadOwner } from '../../src/db/strict-v2-dead-owner-recovery.js';
import { readStrictV2DeadOwnerUncertainty } from '../../src/db/strict-v2-dead-owner-uncertainty.js';
import { STRICT_V2_SCHEMA_SQL } from '../../src/db/strict-v2-schema.js';
import { strictV2SettlementBaseSchemaValid } from '../../src/db/strict-v2-settlement-schema.js';
import { strictV2Fixture } from './strict-v2-fixture.js';

describe('strict v2 versioned guard integration', () => {
  it.each([10, 16, 17, 18, 19])(
    'accepts version %s and fails closed on damaged protections',
    (version) => {
      const db = strictV2Fixture();
      try {
        if (version < 19)
          db.exec(
            'DROP TABLE strict_v2_generation_pricing_evidence; DELETE FROM _migrations WHERE version = 19',
          );
        if (version < 18)
          db.exec(
            'DROP TABLE strict_v2_parent_provenance; DELETE FROM _migrations WHERE version = 18',
          );
        if (version < 17) {
          db.exec(`DROP TABLE strict_v2_spawn_capability_bindings;
          DROP TABLE strict_v2_spawn_capabilities;
          DELETE FROM _migrations WHERE version = 17`);
        }
        if (version === 10) {
          db.pragma('foreign_keys = OFF');
          try {
            db.transaction(() => {
              db.exec(`DROP TABLE strict_v2_attempts;
              ${STRICT_V2_SCHEMA_SQL.match(/CREATE TABLE strict_v2_attempts \([\s\S]*?\n\);/)![0]}
              ${STRICT_V2_SCHEMA_SQL.match(/CREATE UNIQUE INDEX strict_v2_one_live_attempt[\s\S]*?;/)![0]}
              ${Array.from(STRICT_V2_SCHEMA_SQL.matchAll(/CREATE TRIGGER strict_v2_attempt_\w+[\s\S]*?END;/g), (match) => match[0]).join('\n')}`);
              db.exec(
                `INSERT INTO strict_v2_attempts VALUES ('root', 1, ${process.pid}, 'identity', 'nonce', 'active', 'now', NULL)`,
              );
              db.exec('DELETE FROM _migrations WHERE version = 16');
            }).immediate();
          } finally {
            db.pragma('foreign_keys = ON');
          }
        }
        expect(() => db.transaction(() => assertAdmissionSchema(db)).deferred()).not.toThrow();
        expect(db.transaction(() => strictV2SettlementBaseSchemaValid(db)).deferred()).toBe(true);

        db.exec('DROP TRIGGER strict_v2_attempt_no_delete');
        expect(() => db.transaction(() => assertAdmissionSchema(db)).deferred()).toThrow(
          'Strict v2 admission schema unavailable or invalid',
        );
        expect(db.transaction(() => strictV2SettlementBaseSchemaValid(db)).deferred()).toBe(false);
        expect(observeStrictV2DeadOwner(db, 'root')).toBeNull();
        expect(() => readStrictV2DeadOwnerUncertainty(db, 'root')).toThrow(
          'Strict v2 schema unavailable or invalid',
        );
      } finally {
        db.close();
      }
    },
  );
});
