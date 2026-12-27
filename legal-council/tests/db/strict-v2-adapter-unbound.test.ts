import type Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  adaptVerifiedStrictV2GenerationHistory,
  replayExperimentalPersistedStrictV2Generations,
} from '../../src/services/strict-v2-experimental.js';
import { collectStrictV2RawHistory } from '../../src/db/strict-v2-history.js';
import { checkStrictV2SpawnEvidence } from '../../src/db/strict-v2-adapter-spawn-evidence.js';
import { strictV2Decode, strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import {
  publishAcceptedActorHistory,
  strictV2InitialFixture,
} from './strict-v2-accepted-fixture.js';

const binding = {
  engineRevision: 'strict-worker-v1' as const,
  pricingVersion: 'token-v1' as const,
  credentialScope: 'account:1',
};

function append(
  db: Database.Database,
  generation: number,
  kind: string,
  args: unknown,
  owner: { pid: number; identity: string } | null = null,
  operationId = `${kind}-${generation}`,
): void {
  const envelope = strictV2Encode({
    rootId: 'root',
    generation,
    workerPid: owner?.pid ?? null,
    processIdentity: owner?.identity ?? null,
    handshakeNonceId: `nonce-${generation}`,
    operationId,
    kind,
    arguments: args,
    child: null,
  });
  const result = strictV2Encode(null);
  const revision = (
    db
      .prepare(
        "UPDATE strict_v2_roots SET root_revision = root_revision + 1 WHERE root_id = 'root' RETURNING root_revision",
      )
      .get() as {
      root_revision: number;
    }
  ).root_revision;
  db.prepare(
    `INSERT INTO strict_v2_journal VALUES ('root', ?, 2, ?, ?, ?, NULL, NULL, NULL, ?, ?, NULL, 'later')`,
  ).run(revision, operationId, kind, generation, Buffer.from(envelope.json), envelope.sha256);
  db.prepare(`INSERT INTO strict_v2_operation_receipts VALUES (?, 'root', ?, ?, ?, ?, ?, ?)`).run(
    operationId,
    generation,
    kind,
    Buffer.from(envelope.json),
    envelope.sha256,
    Buffer.from(result.json),
    result.sha256,
  );
}

function admit(db: Database.Database, generation: number): void {
  const approval = {
    version: 2,
    rootId: 'root',
    requestId: `request-${generation}`,
    previewToken: `preview-${generation}`,
    approvedCapUsd: 2,
    confirmCost: true,
    acknowledgeUncertainCharges: true,
  };
  const receipt = {
    approval,
    decision: 'accepted',
    code: 'accepted',
    generation,
    decidedAt: 'later',
  };
  const approvalBytes = strictV2Encode(approval);
  const receiptBytes = strictV2Encode(receipt);
  db.prepare(
    `INSERT INTO strict_v2_attempts VALUES ('root', ?, NULL, NULL, ?, 'unbound', 'later', NULL)`,
  ).run(generation, `nonce-${generation}`);
  db.prepare(`INSERT INTO strict_v2_spawn_capabilities VALUES ('root', ?, ?, 'later')`).run(
    generation,
    generation.toString(16).padStart(64, '0'),
  );
  db.prepare(`INSERT INTO strict_v2_resume_decisions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'root',
    approval.requestId,
    Buffer.from(approvalBytes.json),
    approvalBytes.sha256,
    'accepted',
    'accepted',
    Buffer.from(receiptBytes.json),
    receiptBytes.sha256,
    generation,
    'later',
  );
  db.prepare("UPDATE strict_v2_roots SET active_generation = ? WHERE root_id = 'root'").run(
    generation,
  );
  db.prepare("UPDATE runs SET status = 'running' WHERE id = 'root'").run();
  append(db, generation, 'resume_admitted', {
    requestId: approval.requestId,
    previewToken: approval.previewToken,
    approvedCapUsd: approval.approvedCapUsd,
  });
}

function fixture(): Database.Database {
  const { db, input } = strictV2InitialFixture();
  publishAcceptedActorHistory(db, input);
  admit(db, 2);
  return db;
}

function bind(db: Database.Database): void {
  db.prepare(
    "UPDATE strict_v2_attempts SET worker_pid = ?, process_identity = 'owner-2', state = 'active' WHERE generation = 2",
  ).run(process.pid);
  db.prepare(
    "INSERT INTO strict_v2_spawn_capability_bindings VALUES ('root', 2, ?, 'owner-2', 'later')",
  ).run(process.pid);
  append(
    db,
    2,
    'resume_bound',
    { ownerPid: process.pid, processIdentity: 'owner-2' },
    { pid: process.pid, identity: 'owner-2' },
  );
}

function abandon(db: Database.Database): void {
  db.prepare(
    "UPDATE strict_v2_attempts SET state = 'abandoned', ended_at = 'later' WHERE generation = 2",
  ).run();
  append(db, 2, 'resume_abandoned', {});
}

describe('persisted unbound generation adapter', () => {
  it.each(['unbound', 'bound', 'abandoned', 'readmitted'] as const)(
    'replays %s evidence without granting admission',
    (mode) => {
      const db = fixture();
      try {
        if (mode === 'bound') bind(db);
        if (mode === 'abandoned' || mode === 'readmitted') abandon(db);
        if (mode === 'readmitted') {
          append(db, 2, 'error', {});
          db.prepare("UPDATE runs SET status = 'errored' WHERE id = 'root'").run();
          admit(db, 3);
        }
        const result = adaptVerifiedStrictV2GenerationHistory(db, 'root', binding);
        expect(result.admissionAllowed).toBe(false);
        expect(result.state.attempts.at(-1)).toMatchObject({
          generation: mode === 'readmitted' ? 3 : 2,
          state: mode === 'bound' ? 'active' : mode === 'abandoned' ? 'abandoned' : 'unbound',
          ownerPid: mode === 'bound' ? process.pid : null,
          processIdentity: mode === 'bound' ? 'owner-2' : null,
        });
        expect(replayExperimentalPersistedStrictV2Generations(db, 'root').admissionAllowed).toBe(
          false,
        );
        const events = result.history.journal.map(
          (entry) =>
            strictV2Decode(entry) as {
              event: { type: string };
            },
        );
        expect(events.some((entry) => entry.event.type === 'resume_admitted')).toBe(true);
      } finally {
        db.close();
      }
    },
  );

  it.each([
    [
      'missing capability',
      'DROP TRIGGER strict_v2_spawn_capability_no_delete; DELETE FROM strict_v2_spawn_capabilities',
    ],
    [
      'wrong capability timestamp',
      "DROP TRIGGER strict_v2_spawn_capability_no_update; UPDATE strict_v2_spawn_capabilities SET created_at = 'wrong'",
    ],
    [
      'malformed capability hash',
      "PRAGMA ignore_check_constraints = ON; DROP TRIGGER strict_v2_spawn_capability_no_update; UPDATE strict_v2_spawn_capabilities SET capability_sha256 = 'bad'",
    ],
    [
      'missing binding',
      'DROP TRIGGER strict_v2_spawn_capability_binding_no_delete; DELETE FROM strict_v2_spawn_capability_bindings',
    ],
    [
      'wrong binding PID',
      'DROP TRIGGER strict_v2_spawn_capability_binding_no_update; UPDATE strict_v2_spawn_capability_bindings SET worker_pid = worker_pid + 1',
    ],
    [
      'wrong binding identity',
      "DROP TRIGGER strict_v2_spawn_capability_binding_no_update; UPDATE strict_v2_spawn_capability_bindings SET process_identity = 'wrong'",
    ],
    [
      'wrong binding timestamp',
      "DROP TRIGGER strict_v2_spawn_capability_binding_no_update; UPDATE strict_v2_spawn_capability_bindings SET bound_at = 'wrong'",
    ],
  ])('rejects %s in both generation adapters', (_label, mutation) => {
    const db = fixture();
    try {
      bind(db);
      db.pragma('foreign_keys = OFF');
      db.exec(mutation);
      expect(() => adaptVerifiedStrictV2GenerationHistory(db, 'root', binding)).toThrow();
      expect(() => replayExperimentalPersistedStrictV2Generations(db, 'root')).toThrow();
    } finally {
      db.close();
    }
  });

  it.each(['unbound', 'abandoned'] as const)(
    'rejects an extra binding for an %s attempt',
    (state) => {
      const db = fixture();
      try {
        if (state === 'abandoned') abandon(db);
        db.prepare(
          "INSERT INTO strict_v2_spawn_capability_bindings VALUES ('root', 2, 42, 'extra', 'later')",
        ).run();
        expect(() => adaptVerifiedStrictV2GenerationHistory(db, 'root', binding)).toThrow();
        expect(() => replayExperimentalPersistedStrictV2Generations(db, 'root')).toThrow();
      } finally {
        db.close();
      }
    },
  );

  it('rejects capability evidence on the initial generation', () => {
    const db = fixture();
    try {
      db.prepare("INSERT INTO strict_v2_spawn_capabilities VALUES ('root', 1, ?, 'now')").run(
        'f'.repeat(64),
      );
      expect(() => adaptVerifiedStrictV2GenerationHistory(db, 'root', binding)).toThrow();
    } finally {
      db.close();
    }
  });

  it('includes connected-family spawn evidence rather than hiding foreign ownership', () => {
    const db = fixture();
    try {
      db.pragma('foreign_keys = OFF');
      db.prepare("INSERT INTO strict_v2_spawn_capabilities VALUES ('child', 2, ?, 'later')").run(
        'f'.repeat(64),
      );
      expect(collectStrictV2RawHistory(db, 'root').spawnCapabilities).toHaveLength(2);
      expect(() => adaptVerifiedStrictV2GenerationHistory(db, 'root', binding)).toThrow();
    } finally {
      db.close();
    }
  });

  it('rejects duplicate and orphaned evidence even in malformed raw rows', () => {
    const db = fixture();
    try {
      bind(db);
      const raw = collectStrictV2RawHistory(db, 'root');
      const capability = raw.spawnCapabilities[0];
      const extraBinding = raw.spawnBindings[0];
      for (const changed of [
        { ...raw, spawnCapabilities: [capability, capability] },
        { ...raw, spawnBindings: [extraBinding, extraBinding] },
        { ...raw, spawnCapabilities: [...raw.spawnCapabilities, { ...capability, generation: 3 }] },
        { ...raw, spawnBindings: [...raw.spawnBindings, { ...extraBinding, generation: 3 }] },
      ]) {
        expect(() => checkStrictV2SpawnEvidence(changed, 'root')).toThrow();
      }
    } finally {
      db.close();
    }
  });

  it('rejects capability and binding evidence attached to a legacy resume event', () => {
    const db = fixture();
    try {
      bind(db);
      const raw = collectStrictV2RawHistory(db, 'root');
      const journal = raw.journal.map((row) =>
        row.generation === 2 && row.operation_type === 'resume_admitted'
          ? { ...row, operation_type: 'resume' }
          : row,
      );
      expect(() => checkStrictV2SpawnEvidence({ ...raw, journal }, 'root')).toThrow();
    } finally {
      db.close();
    }
  });

  it('accepts an initial pre-v17 history without fabricated capability evidence', () => {
    const { db, input } = strictV2InitialFixture();
    try {
      publishAcceptedActorHistory(db, input);
      db.exec(`DROP TABLE strict_v2_parent_provenance;
        DELETE FROM _migrations WHERE version = 18;
        DROP TABLE strict_v2_spawn_capability_bindings;
        DROP TABLE strict_v2_spawn_capabilities;
        DELETE FROM _migrations WHERE version = 17`);
      const raw = collectStrictV2RawHistory(db, 'root');
      expect(raw.spawnCapabilities).toEqual([]);
      expect(raw.spawnBindings).toEqual([]);
      expect(adaptVerifiedStrictV2GenerationHistory(db, 'root', binding).admissionAllowed).toBe(
        false,
      );
    } finally {
      db.close();
    }
  });

  it('refuses missing v17 tables and still reads pre-v17 raw history', () => {
    const db = fixture();
    try {
      db.exec('DROP TABLE strict_v2_spawn_capability_bindings');
      expect(() => collectStrictV2RawHistory(db, 'root')).toThrow(/schema unavailable/);
      db.exec(
        'DROP TABLE strict_v2_parent_provenance; DELETE FROM _migrations WHERE version = 18; DROP TABLE strict_v2_spawn_capabilities; DELETE FROM _migrations WHERE version = 17',
      );
      const raw = collectStrictV2RawHistory(db, 'root');
      expect(raw.spawnCapabilities).toEqual([]);
      expect(raw.spawnBindings).toEqual([]);
      expect(() => adaptVerifiedStrictV2GenerationHistory(db, 'root', binding)).toThrow();
    } finally {
      db.close();
    }
  });

  it.each([
    [
      'extra admitted argument',
      'resume_admitted',
      { requestId: 'request-2', previewToken: 'preview-2', approvedCapUsd: 2, extra: true },
    ],
    [
      'mismatched approval',
      'resume_admitted',
      { requestId: 'request-2', previewToken: 'wrong', approvedCapUsd: 2 },
    ],
    ['extra abandonment argument', 'resume_abandoned', { reason: 'unknown' }],
  ])('rejects %s', (_label, kind, args) => {
    const db = fixture();
    try {
      if (kind === 'resume_abandoned') abandon(db);
      const operationId = `${kind}-2`;
      const row = db
        .prepare('SELECT arguments_bytes FROM strict_v2_journal WHERE operation_id = ?')
        .get(operationId) as {
        arguments_bytes: Buffer;
      };
      const envelope = JSON.parse(row.arguments_bytes.toString()) as Record<string, unknown>;
      envelope.arguments = args;
      const bytes = strictV2Encode(envelope);
      db.exec(
        'DROP TRIGGER strict_v2_journal_no_update; DROP TRIGGER strict_v2_operation_receipts_no_update',
      );
      db.prepare(
        'UPDATE strict_v2_journal SET arguments_bytes = ?, arguments_sha256 = ? WHERE operation_id = ?',
      ).run(Buffer.from(bytes.json), bytes.sha256, operationId);
      db.prepare(
        'UPDATE strict_v2_operation_receipts SET arguments_bytes = ?, arguments_sha256 = ? WHERE operation_id = ?',
      ).run(Buffer.from(bytes.json), bytes.sha256, operationId);
      expect(() => adaptVerifiedStrictV2GenerationHistory(db, 'root', binding)).toThrow();
      expect(() => replayExperimentalPersistedStrictV2Generations(db, 'root')).toThrow();
    } finally {
      db.close();
    }
  });

  it('rejects binding after abandonment', () => {
    const db = fixture();
    try {
      abandon(db);
      append(
        db,
        2,
        'resume_bound',
        { ownerPid: process.pid, processIdentity: 'owner-2' },
        {
          pid: process.pid,
          identity: 'owner-2',
        },
      );
      expect(() => adaptVerifiedStrictV2GenerationHistory(db, 'root', binding)).toThrow();
    } finally {
      db.close();
    }
  });

  it('rejects a worker event before binding', () => {
    const db = fixture();
    try {
      append(db, 2, 'drain', { state: 'drained' });
      expect(() => adaptVerifiedStrictV2GenerationHistory(db, 'root', binding)).toThrow();
      expect(() => replayExperimentalPersistedStrictV2Generations(db, 'root')).toThrow();
    } finally {
      db.close();
    }
  });

  it.each([
    ['wrong owner', { ownerPid: 1, processIdentity: 'owner-2' }],
    ['extra field', { ownerPid: process.pid, processIdentity: 'owner-2', extra: true }],
  ])('rejects a binding with %s', (_label, args) => {
    const db = fixture();
    try {
      db.prepare(
        "UPDATE strict_v2_attempts SET worker_pid = ?, process_identity = 'owner-2', state = 'active' WHERE generation = 2",
      ).run(process.pid);
      append(db, 2, 'resume_bound', args, { pid: process.pid, identity: 'owner-2' });
      expect(() => adaptVerifiedStrictV2GenerationHistory(db, 'root', binding)).toThrow();
      expect(() => replayExperimentalPersistedStrictV2Generations(db, 'root')).toThrow();
    } finally {
      db.close();
    }
  });

  it('rejects a second binding', () => {
    const db = fixture();
    try {
      bind(db);
      append(
        db,
        2,
        'resume_bound',
        { ownerPid: process.pid, processIdentity: 'owner-2' },
        {
          pid: process.pid,
          identity: 'owner-2',
        },
        'second-bind',
      );
      expect(() => adaptVerifiedStrictV2GenerationHistory(db, 'root', binding)).toThrow();
    } finally {
      db.close();
    }
  });
});
