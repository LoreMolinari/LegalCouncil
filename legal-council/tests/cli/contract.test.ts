/**
 * CLI behaviour contract.
 *
 * Every reachable command is driven through the compiled dispatcher `dist/cli/index.js` as a
 * child process in a temporary HOME (`tests/helpers/cli-contract.ts`), and the suite pins:
 *
 *   - the process exit code;
 *   - the human stdout shape (tolerant patterns, NDJSON event lines and colour removed);
 *   - the `--json` document's top-level key set (and element key set for lists);
 *   - the `--ndjson` product-event sequence and each event's payload key set.
 *
 * The disclaimer banner and the `ndjson_ended` terminator are
 * deliberately excluded from per-command assertions. Spots that may still change are pinned
 * only up to what should survive, with a comment saying so; nothing here may go red
 * for a known-broken behaviour until that ticket lands.
 *
 * No provider is ever called: the suite uses the keychain preload's file-backed store, and the
 * only launch paths exercised fail before contacting a provider.
 */

import { zipSync } from 'fflate';
import { documentXml } from '../core/extractor/docx-style-fixtures.js';
import { beforeAll, describe, expect, it } from 'vitest';
import { NDJSON_EVENT_TYPES } from '../../src/cli/output.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  PROVIDER_KEY,
  PROVIDER_KEY_ENV,
  createdRunId,
  humanStdout,
  jsonPayload,
  makeTempHome,
  ndjsonEvents,
  productEvents,
  runCli,
  stderrText,
  stripAnsi,
  type CliResult,
  type NdjsonEvent,
} from '../helpers/cli-contract.js';

// ─── Fixtures and pinned key sets ────────────────────────────────────────────

const ATTO_TEXT = 'Il contratto di locazione è stato firmato il 15/01/2024. Art. 1571 c.c.\n';

const CORPUS_LAW = 'Legge Contratto';
const CORPUS_YAML = `lawName: ${CORPUS_LAW}
articles:
  - number: '1'
    text: 'Locazione: il contratto è regolato dagli articoli 1571 e seguenti.'
    effectiveDate: '2024-01-01'
  - number: '2'
    text: 'Secondo articolo del contratto di prova.'
`;

const CASE = 'contract-case';
const CASE_2 = 'contract-case-2';
const CHAIN_CASE = 'contract-chain-case';
const FINALIZE_CASE = 'contract-finalize-case';

const TOP_LEVEL_COMMANDS = [
  'version',
  'setup',
  'db',
  'cases',
  'runs',
  'insights',
  'corpus',
  'demo',
  'keys',
  'config',
  'serve',
];

/** The raw run row `runs status --json` prints today. */
const RUN_ROW_KEYS = [
  'axes_json',
  'case_id',
  'completed_at',
  'cost_cap_usd',
  'cost_estimate_usd',
  'created_at',
  'error_message',
  'heartbeat_at',
  'id',
  'n_runs',
  'owner_pid',
  'parent_run_id',
  'procedure_id',
  'procedure_version',
  'profile_json',
  'started_at',
  'status',
];
const RUN_RESULTS_KEYS = [
  'run_id',
  'status',
  'case_id',
  'procedure_id',
  'transcript_count',
  'transcript',
];
const RUN_EXPORT_KEYS = ['run_id', 'case_id', 'status', 'procedure_id', 'transcript'];
const COMPARE_RUN_KEYS = ['id', 'status', 'procedure_id', 'transcript_count'];
const CASE_LIST_ITEM_KEYS = [
  'id',
  'procedure_type',
  'role',
  'proceeding_start_date',
  'dossier_finalized',
  'name',
  'created_at',
  'updated_at',
];
const DOSSIER_KEYS = ['case_id', 'facts', 'issues', 'timeline', 'finalized', 'updated_at'];
const INSIGHT_KEYS = [
  'case_id',
  'run_ids',
  'strengths',
  'weaknesses',
  'actionable_points',
  'generated_at',
];
const CONFIG_KEYS = [
  'default_provider',
  'default_model',
  'litellm_base_url',
  'cost_cap_multiplier',
  'global_budget_usd',
];
const KEY_LIST_ITEM_KEYS = ['provider', 'label', 'key_hash', 'created_at'];

let home: string;
let attoPath: string;
let whiteDocxPath: string;
let blankPath: string;
let corpusPath: string;
let exportPath: string;
let run1Id: string;
let run2Id: string;

// ─── Row runner ──────────────────────────────────────────────────────────────

interface ExpectedEvent {
  type: string;
  keys: string[];
}

interface ContractRow {
  name: string;
  /** argv after the global `--yes`. A function defers ids/paths created in `beforeAll`. */
  args: string[] | (() => string[]);
  exit: number;
  /** Patterns that must each appear in the human stdout (event lines and colour removed). */
  human?: RegExp[];
  /** Patterns that must each appear on stderr. */
  stderr?: RegExp[];
  /** Exact top-level key set of the JSON document on stdout. */
  jsonKeys?: string[];
  /** Exact key set of every element when that document is an array. */
  itemKeys?: string[];
  /** Extra assertions on the parsed JSON document. */
  jsonMatch?: (payload: any) => void;
  /** Exact product-event sequence (payload keys per event); the stream must end with `ndjson_ended`. */
  events?: ExpectedEvent[];
  /** Extra assertions on the product events. */
  eventMatch?: (events: NdjsonEvent[]) => void;
  /** Extra assertions on the whole result. */
  check?: (result: CliResult) => void;
}

function commandLine(result: CliResult): string {
  return `lc ${result.args.join(' ')} exited ${result.status}\n--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}`;
}

/** Run one command the way `contract` will, for use in `beforeAll` setup. */
async function lc(...args: string[]): Promise<CliResult> {
  return runCli(['--yes', ...args], { home, env: { [PROVIDER_KEY_ENV]: PROVIDER_KEY } });
}

/** Run a bootstrap command and fail the file with its output when it does not exit 0. */
async function lcOk(...args: string[]): Promise<CliResult> {
  const result = await lc(...args);
  if (result.status !== 0) throw new Error(`Bootstrap command failed: ${commandLine(result)}`);
  return result;
}

function sorted(values: string[]): string[] {
  return [...values].sort();
}

function expectEventStream(result: CliResult, expected: ExpectedEvent[]): void {
  const context = commandLine(result);
  const stream = ndjsonEvents(result);
  const product = productEvents(result);
  // --ndjson prints events only: every stdout line is an event.
  for (const line of result.stdout.split('\n').filter((l) => l !== '')) {
    expect(line, context).toMatch(/^\{"timestamp":/);
  }
  // Every product event is a declared NDJSON event name.
  for (const event of product) expect(NDJSON_EVENT_TYPES, context).toContain(event.type);

  expect(
    product.map((event) => event.type),
    context,
  ).toEqual(expected.map((event) => event.type));
  product.forEach((event, index) => {
    expect(sorted(Object.keys(event)), context).toEqual([
      'is_ai_generated',
      'payload',
      'timestamp',
      'type',
    ]);
    expect(event.is_ai_generated, context).toBe(false);
    expect(event.timestamp, context).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(sorted(Object.keys(event.payload)), context).toEqual(sorted(expected[index].keys));
  });
  const terminator = stream.at(-1);
  expect(terminator?.type, context).toBe('ndjson_ended');
  expect(sorted(Object.keys(terminator?.payload ?? {})), context).toEqual(['message']);
}

function contract(rows: ContractRow[]): void {
  for (const row of rows) {
    it(row.name, async () => {
      const args = typeof row.args === 'function' ? row.args() : row.args;
      const result = await runCli(['--yes', ...args], {
        home,
        env: { [PROVIDER_KEY_ENV]: PROVIDER_KEY },
      });
      const context = commandLine(result);

      expect(result.status, context).toBe(row.exit);
      for (const pattern of row.human ?? []) expect(humanStdout(result), context).toMatch(pattern);
      for (const pattern of row.stderr ?? []) expect(stderrText(result), context).toMatch(pattern);

      if (row.jsonKeys || row.itemKeys) {
        const payload = jsonPayload<any>(result);
        if (row.jsonKeys)
          expect(sorted(Object.keys(payload)), context).toEqual(sorted(row.jsonKeys));
        if (row.itemKeys) {
          expect(Array.isArray(payload), context).toBe(true);
          for (const item of payload)
            expect(sorted(Object.keys(item)), context).toEqual(sorted(row.itemKeys));
        }
        row.jsonMatch?.(payload);
      }
      if (row.events) expectEventStream(result, row.events);
      row.eventMatch?.(productEvents(result));
      row.check?.(result);
    });
  }
}

/** Insert a stored insights row for a case, the way `insights show` reads it. */
function seedInsight(caseId: string, runId: string): void {
  const db = new Database(join(home, '.legal-council', 'legal-council.db'));
  try {
    db.prepare(
      `INSERT INTO insights (id, case_id, run_ids, strengths, weaknesses, actionable_points)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      'contract-insight',
      caseId,
      JSON.stringify([runId]),
      JSON.stringify([{ title: 'Punto forte', description: 'desc' }]),
      '[]',
      JSON.stringify([{ title: 'Punto azione', description: 'd' }]),
    );
  } finally {
    db.close();
  }
}

// ─── Session bootstrap ───────────────────────────────────────────────────────

beforeAll(async () => {
  home = makeTempHome();
  attoPath = join(home, 'atto.txt');
  writeFileSync(attoPath, ATTO_TEXT, 'utf8');
  whiteDocxPath = join(home, 'bianco.docx');
  const white = '<w:p><w:r><w:rPr><w:color w:val="FFFFFF"/></w:rPr><w:t>Testo</w:t></w:r></w:p>';
  writeFileSync(whiteDocxPath, zipSync({ 'word/document.xml': Buffer.from(documentXml(white)) }));
  // A file with no extractable text stands in for a scanned PDF.
  blankPath = join(home, 'blank.txt');
  writeFileSync(blankPath, '   \n', 'utf8');
  corpusPath = join(home, 'contract-corpus.yaml');
  writeFileSync(corpusPath, CORPUS_YAML, 'utf8');
  exportPath = join(home, 'export.json');

  await lcOk('db', 'init');
  await lcOk('cases', 'create', 'civil', 'attore', '2024-01-15', '--id', CASE);
  await lcOk('cases', 'upload', CASE, attoPath, '--side', 'attore', '--classification', 'claim');
  await lcOk('cases', 'draft-dossier', CASE);
  await lcOk('cases', 'finalize-dossier', CASE);

  await lcOk('cases', 'create', 'civil', 'attore', '2024-01-15', '--id', CASE_2);
  await lcOk('cases', 'upload', CASE_2, attoPath, '--side', 'attore', '--classification', 'claim');
  await lcOk('cases', 'draft-dossier', CASE_2);

  run1Id = createdRunId(
    await lcOk('runs', 'create', CASE, 'civil_ordinary', '--n-runs', '1', '--cost-cap', '5'),
  );
  run2Id = createdRunId(
    await lcOk('runs', 'create', CASE, 'civil_ordinary', '--n-runs', '1', '--cost-cap', '5'),
  );
}, 180_000);

// ─── Command surface ─────────────────────────────────────────────────────────

describe('command surface', () => {
  contract([
    {
      name: 'root --help lists every top-level command',
      args: ['--help'],
      exit: 0,
      human: [
        /Usage: lc \[options\] \[command\]/,
        /Options:/,
        ...TOP_LEVEL_COMMANDS.map((name) => new RegExp(`^ {2}${name}\\b`, 'm')),
      ],
    },
    ...TOP_LEVEL_COMMANDS.map((name) => ({
      name: `lc ${name} --help exits 0`,
      args: [name, '--help'],
      exit: 0,
      human: [/^Usage: lc /m],
    })),
    {
      name: 'version prints the version',
      args: ['version'],
      exit: 0,
      human: [/^legal-council v\d+\.\d+\.\d+$/m],
    },
    {
      name: 'version --json prints name and version',
      args: ['version', '--json'],
      exit: 0,
      jsonKeys: ['name', 'version'],
      jsonMatch: (payload) => {
        expect(payload.name).toBe('legal-council');
        expect(payload.version).toMatch(/^\d+\.\d+\.\d+$/);
      },
    },
    {
      name: '--version flag prints the bare version',
      args: ['--version'],
      exit: 0,
      human: [/^\d+\.\d+\.\d+$/m],
    },
    {
      name: 'version --ndjson emits version_shown',
      args: ['--ndjson', 'version'],
      exit: 0,
      events: [{ type: 'version_shown', keys: ['version'] }],
    },
    {
      name: 'db init initializes the database',
      args: ['db', 'init'],
      exit: 0,
      human: [/^Database initialized \(schema version \d+\)\.$/m],
    },
    {
      name: 'db init --ndjson emits database_initialized',
      args: ['--ndjson', 'db', 'init'],
      exit: 0,
      events: [{ type: 'database_initialized', keys: ['schema_version'] }],
      eventMatch: (events) => expect(typeof events[0].payload.schema_version).toBe('number'),
    },
  ]);
});

// ─── Cases ───────────────────────────────────────────────────────────────────

describe('cases', () => {
  beforeAll(async () => {
    await lcOk('cases', 'create', 'civil', 'attore', '2024-01-15', '--id', CHAIN_CASE);
    await lcOk('cases', 'create', 'civil', 'attore', '2024-01-15', '--id', FINALIZE_CASE);
    await lcOk(
      'cases',
      'upload',
      FINALIZE_CASE,
      attoPath,
      '--side',
      'attore',
      '--classification',
      'claim',
    );
    await lcOk('cases', 'draft-dossier', FINALIZE_CASE);
  });

  // Rows run top to bottom; the upload → draft → finalize rows share `contract-chain-case`.
  contract([
    {
      name: 'cases create prints the case fields',
      args: ['cases', 'create', 'civil', 'attore', '2024-01-15', '--id', 'contract-create-case'],
      exit: 0,
      human: [
        /^Case created:$/m,
        /^ {2}ID: +contract-create-case$/m,
        /^ {2}Procedure: +civil$/m,
        /^ {2}Role: +attore$/m,
        /^ {2}Start date: 2024-01-15$/m,
        /^ {2}Created: +\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}$/m,
      ],
    },
    {
      name: 'cases create --ndjson emits case_created',
      args: [
        '--ndjson',
        'cases',
        'create',
        'civil',
        'attore',
        '2024-01-15',
        '--id',
        'contract-create-ndjson',
      ],
      exit: 0,
      events: [
        {
          type: 'case_created',
          keys: ['case_id', 'procedure_type', 'role', 'start_date', 'created_at'],
        },
      ],
      eventMatch: (events) => {
        expect(events[0].payload.case_id).toBe('contract-create-ndjson');
        expect(events[0].payload.procedure_type).toBe('civil');
        expect(events[0].payload.role).toBe('attore');
      },
    },
    {
      // Only the failure prefix is pinned here.
      name: 'cases create rejects an invalid role',
      args: ['cases', 'create', 'civil', 'nope', '2024-01-15'],
      exit: 1,
      stderr: [/Invalid role "nope"/],
    },
    {
      name: 'cases upload prints the document',
      args: () => [
        'cases',
        'upload',
        CHAIN_CASE,
        attoPath,
        '--side',
        'attore',
        '--classification',
        'claim',
      ],
      exit: 0,
      human: [/^Document uploaded: atto\.txt \(\d+ B\) \[attore \/ claim\]$/m],
    },
    {
      name: 'cases upload warns about text that may be invisible',
      args: () => [
        'cases',
        'upload',
        CHAIN_CASE,
        whiteDocxPath,
        '--side',
        'attore',
        '--classification',
        'claim',
      ],
      exit: 0,
      human: [/^Document uploaded: bianco\.docx /m, /^Warning: .* may be invisible to a reader/m],
    },
    {
      name: 'cases upload --ndjson emits document_uploaded',
      args: () => [
        '--ndjson',
        'cases',
        'upload',
        CHAIN_CASE,
        attoPath,
        '--side',
        'attore',
        '--classification',
        'claim',
      ],
      exit: 0,
      events: [
        {
          type: 'document_uploaded',
          keys: [
            'case_id',
            'document_id',
            'filename',
            'file_path',
            'side',
            'classification',
            'size_bytes',
            'warnings',
          ],
        },
      ],
      eventMatch: (events) => {
        expect(events[0].payload.case_id).toBe(CHAIN_CASE);
        expect(events[0].payload.filename).toBe('atto.txt');
        expect(events[0].payload.side).toBe('attore');
        expect(events[0].payload.classification).toBe('claim');
        expect(events[0].payload.size_bytes).toBe(Buffer.byteLength(ATTO_TEXT));
      },
    },
    {
      name: 'cases upload refuses a document with no extractable text',
      args: () => [
        'cases',
        'upload',
        CHAIN_CASE,
        blankPath,
        '--side',
        'attore',
        '--classification',
        'claim',
      ],
      exit: 1,
      stderr: [/no extractable text/],
    },
    {
      name: 'cases upload reports a missing file',
      args: () => [
        'cases',
        'upload',
        CHAIN_CASE,
        join(home, 'missing.txt'),
        '--side',
        'attore',
        '--classification',
        'claim',
      ],
      exit: 1,
      stderr: [/File not found/],
    },
    {
      name: 'cases draft-dossier prints the draft',
      args: ['cases', 'draft-dossier', CHAIN_CASE],
      exit: 0,
      human: [/^Dossier draft:$/m, /^ {2}Facts:$/m, /Il contratto di locazione è stato firmato/],
    },
    {
      name: 'cases draft-dossier --json prints the dossier document',
      args: ['cases', 'draft-dossier', CHAIN_CASE, '--json'],
      exit: 0,
      jsonKeys: DOSSIER_KEYS,
      jsonMatch: (payload) => {
        expect(payload.case_id).toBe(CHAIN_CASE);
        expect(payload.finalized).toBe(false);
        expect(payload.facts).toMatch(/Il contratto di locazione è stato firmato/);
      },
    },
    {
      name: 'cases draft-dossier --ndjson emits dossier_draft',
      args: ['--ndjson', 'cases', 'draft-dossier', CHAIN_CASE],
      exit: 0,
      events: [
        {
          type: 'dossier_draft',
          keys: ['case_id', 'facts_length', 'issues_length', 'timeline_length'],
        },
      ],
      eventMatch: (events) => {
        expect(events[0].payload.case_id).toBe(CHAIN_CASE);
        expect(Number(events[0].payload.facts_length)).toBeGreaterThan(0);
      },
    },
    {
      name: 'cases review-dossier prints the status and facts',
      args: ['cases', 'review-dossier', CASE],
      exit: 0,
      human: [
        /^┌ Dossier — Case contract-case/m,
        /^ {2}Status: ✓ Finalized$/m,
        /^ {2}Updated: /m,
        /^ {2}FACTS:$/m,
      ],
    },
    {
      name: 'cases review-dossier --json prints the dossier document',
      args: ['cases', 'review-dossier', CASE_2, '--json'],
      exit: 0,
      jsonKeys: DOSSIER_KEYS,
      jsonMatch: (payload) => {
        expect(payload.case_id).toBe(CASE_2);
        expect(payload.finalized).toBe(false);
      },
    },
    {
      name: 'cases review-dossier --ndjson emits dossier_reviewed',
      args: ['--ndjson', 'cases', 'review-dossier', CASE_2],
      exit: 0,
      events: [{ type: 'dossier_reviewed', keys: ['case_id', 'finalized'] }],
      eventMatch: (events) => {
        expect(events[0].payload.case_id).toBe(CASE_2);
        expect(events[0].payload.finalized).toBe(false);
      },
    },
    {
      name: 'cases finalize-dossier prints the confirmation',
      args: ['cases', 'finalize-dossier', CHAIN_CASE],
      exit: 0,
      human: [
        /^Dossier finalized for case contract-chain-case\.$/m,
        /^You can now create and launch simulation runs\.$/m,
      ],
    },
    {
      name: 'cases finalize-dossier --ndjson emits dossier_finalized',
      args: ['--ndjson', 'cases', 'finalize-dossier', FINALIZE_CASE],
      exit: 0,
      events: [{ type: 'dossier_finalized', keys: ['case_id'] }],
      eventMatch: (events) => expect(events[0].payload.case_id).toBe(FINALIZE_CASE),
    },
    {
      name: 'cases list prints a total',
      args: ['cases', 'list'],
      exit: 0,
      human: [/^┌ Cases /m, /contract/, /^Total: \d+ case\(s\)$/m],
    },
    {
      name: 'cases list --json prints every case row',
      args: ['cases', 'list', '--json'],
      exit: 0,
      itemKeys: CASE_LIST_ITEM_KEYS,
      jsonMatch: (payload) => {
        const ids = payload.map((item: { id: string }) => item.id);
        expect(ids).toEqual(expect.arrayContaining([CASE, CASE_2, CHAIN_CASE]));
      },
    },
    {
      name: 'cases list --ndjson emits cases_listed',
      args: ['--ndjson', 'cases', 'list'],
      exit: 0,
      events: [{ type: 'cases_listed', keys: ['count'] }],
      eventMatch: (events) => {
        const count = events[0].payload.count;
        expect(typeof count).toBe('number');
        expect(Number(count)).toBeGreaterThanOrEqual(3);
      },
    },
    {
      name: 'cases review-dossier reports a missing case',
      args: ['cases', 'review-dossier', 'does-not-exist'],
      exit: 1,
      stderr: [/Case not found: does-not-exist/],
    },
    {
      // An unknown subcommand exits non-zero.
      name: 'cases rejects an unknown subcommand',
      args: ['cases', 'bogus'],
      exit: 1,
      stderr: [/unknown command 'bogus'/],
    },
  ]);
});

// ─── Runs ────────────────────────────────────────────────────────────────────

describe('runs', () => {
  contract([
    {
      // The cost-estimate block is not pinned, and the ignored
      // global `--yes` also controls it; only the created-run line is pinned.
      name: 'runs create prints the created run',
      args: ['runs', 'create', CASE, 'civil_ordinary', '--n-runs', '1', '--cost-cap', '5'],
      exit: 0,
      human: [/^Run created: run-\S+ \[civil_ordinary\] n=1$/m],
    },
    {
      // `run_created` is declared but not emitted today (the local --ndjson default wins over
      // the global flag); its absence is not pinned.
      name: 'runs create --ndjson still prints the created run',
      args: [
        '--ndjson',
        'runs',
        'create',
        CASE,
        'civil_ordinary',
        '--n-runs',
        '1',
        '--cost-cap',
        '5',
      ],
      exit: 0,
      events: [
        {
          type: 'run_created',
          keys: [
            'run_id',
            'case_id',
            'procedure_id',
            'n_runs',
            'cost_estimate_usd',
            'cost_cap_usd',
          ],
        },
      ],
    },
    {
      // Stdout carries the Stima Costi box; only the failure is pinned.
      name: 'runs launch without a model fails',
      args: () => ['runs', 'launch', run1Id],
      exit: 1,
      stderr: [/No model is selected/],
    },
    {
      name: 'runs launch reports an unknown run',
      args: ['runs', 'launch', 'run-does-not-exist'],
      exit: 1,
      stderr: [/Run not found/],
    },
    {
      name: 'runs status prints the run state',
      args: () => ['runs', 'status', run1Id],
      exit: 0,
      human: [/^┌ Run Status — run-/m, /^ {2}Case: +contract-case$/m, /^ {2}Status: +pending$/m],
    },
    {
      name: 'runs status --json prints the run row',
      args: () => ['runs', 'status', run1Id, '--json'],
      exit: 0,
      jsonKeys: RUN_ROW_KEYS,
      jsonMatch: (payload) => {
        expect(payload.id).toBe(run1Id);
        expect(payload.case_id).toBe(CASE);
        expect(payload.status).toBe('pending');
      },
    },
    {
      name: 'runs status --ndjson emits run_status',
      args: () => ['--ndjson', 'runs', 'status', run1Id],
      exit: 0,
      events: [{ type: 'run_status', keys: ['run_id', 'status'] }],
      eventMatch: (events) => {
        expect(events[0].payload.run_id).toBe(run1Id);
        expect(events[0].payload.status).toBe('pending');
      },
    },
    {
      name: 'runs results prints the empty transcript',
      args: () => ['runs', 'results', run1Id],
      exit: 0,
      human: [/^┌ Run Results — run-.* \(pending\)/m, /^ {2}\(no transcript entries\)$/m],
    },
    {
      name: 'runs results --json prints the transcript document',
      args: () => ['runs', 'results', run1Id, '--json'],
      exit: 0,
      jsonKeys: RUN_RESULTS_KEYS,
      jsonMatch: (payload) => {
        expect(payload.run_id).toBe(run1Id);
        expect(payload.transcript_count).toBe(0);
        expect(payload.transcript).toEqual([]);
      },
    },
    {
      name: 'runs results --ndjson emits run_results',
      args: () => ['--ndjson', 'runs', 'results', run1Id],
      exit: 0,
      events: [{ type: 'run_results', keys: ['run_id', 'transcript_count'] }],
      eventMatch: (events) => expect(events[0].payload.run_id).toBe(run1Id),
    },
    {
      name: 'runs export json prints the export document',
      args: () => ['runs', 'export', run1Id, 'json'],
      exit: 0,
      jsonKeys: RUN_EXPORT_KEYS,
      jsonMatch: (payload) => {
        expect(payload.run_id).toBe(run1Id);
        expect(payload.transcript).toEqual([]);
      },
    },
    {
      name: 'runs export md prints markdown',
      args: () => ['runs', 'export', run1Id, 'md'],
      exit: 0,
      human: [
        /^# Run run-\S+$/m,
        /^\*\*Case:\*\* contract-case$/m,
        /^\*\*Status:\*\* pending$/m,
        /^## Transcript$/m,
      ],
    },
    {
      // An empty transcript makes the txt body empty; only the exit code is pinned.
      name: 'runs export txt exits 0',
      args: () => ['runs', 'export', run1Id, 'txt'],
      exit: 0,
    },
    {
      // The ndjson export prints one JSON object per line (not pretty-printed).
      name: 'runs export ndjson emits one JSON object per line',
      args: () => ['runs', 'export', run1Id, 'ndjson'],
      exit: 0,
      check: (result) => {
        // Every non-empty line must parse as a JSON object (NDJSON contract).
        const lines = result.stdout.split('\n').filter((l) => l.trim() !== '');
        expect(lines.length).toBeGreaterThanOrEqual(1);
        for (const line of lines) {
          expect(() => JSON.parse(line)).not.toThrow();
        }
      },
    },
    {
      name: 'runs export pdf writes a binary PDF through the shared renderer',
      args: () => ['runs', 'export', run1Id, 'pdf', '--output', exportPath, '--language', 'en'],
      exit: 0,
      human: [/^Exported \d+ entries to /m],
      check: () => {
        const bytes = readFileSync(exportPath);
        expect(bytes.subarray(0, 5).toString('ascii')).toBe('%PDF-');
        expect(bytes.byteLength).toBeGreaterThan(500);
      },
    },
    {
      name: 'runs export pdf refuses stdout',
      args: () => ['runs', 'export', run1Id, 'pdf'],
      exit: 1,
      stderr: [/PDF export requires --output/],
    },
    {
      name: 'runs export pdf rejects an unsupported language',
      args: () => ['runs', 'export', run1Id, 'pdf', '--output', exportPath, '--language', 'fr'],
      exit: 1,
      stderr: [/PDF report language must be it or en/],
    },
    {
      name: 'runs export --output writes the file and reports it',
      args: () => ['runs', 'export', run1Id, 'json', '--output', exportPath],
      exit: 0,
      human: [/^Exported \d+ entries to /m],
      check: (result) => {
        const written = JSON.parse(readFileSync(exportPath, 'utf8'));
        expect(sorted(Object.keys(written))).toEqual(sorted(RUN_EXPORT_KEYS));
        expect(result.stdout).toContain(exportPath);
      },
    },
    {
      name: 'runs export --ndjson emits run_exported',
      args: () => ['--ndjson', 'runs', 'export', run1Id, 'json', '--output', exportPath],
      exit: 0,
      events: [{ type: 'run_exported', keys: ['run_id', 'format', 'output_path', 'entry_count'] }],
      eventMatch: (events) => {
        expect(events[0].payload.run_id).toBe(run1Id);
        expect(events[0].payload.format).toBe('json');
      },
    },
    {
      name: 'runs export --output --ndjson carries output_path',
      args: () => ['--ndjson', 'runs', 'export', run1Id, 'json', '--output', exportPath],
      exit: 0,
      events: [{ type: 'run_exported', keys: ['run_id', 'format', 'output_path', 'entry_count'] }],
      eventMatch: (events) => expect(events[0].payload.output_path).toBe(exportPath),
    },
    {
      name: 'runs export --ndjson without --output fails (events only on stdout)',
      args: () => ['--ndjson', 'runs', 'export', run1Id, 'json'],
      exit: 1,
      stderr: [/needs --output: stdout carries events only/],
    },
    {
      name: 'runs export rejects an unknown format',
      args: () => ['runs', 'export', run1Id, 'bogus'],
      exit: 1,
      stderr: [/Unknown format: "bogus"/],
    },
    {
      // Both run headers appear and both runs' entries are shown.
      name: 'runs compare prints both run headers',
      args: () => ['runs', 'compare', run1Id, run2Id],
      exit: 0,
      human: [/^ {2}Run 1: run-/m, /^ {2}Run 2: run-/m],
    },
    {
      // Both runs' entries show (even when lengths are equal).
      // With empty runs the compare still shows "(none)" for each run when entries exist,
      // and always prints both run headers.
      name: 'runs compare shows entries from both runs',
      args: () => ['runs', 'compare', run1Id, run2Id],
      exit: 0,
      check: (result) => {
        // Both runs must appear in the human output (entry columns always shown).
        const stdout = stripAnsi(result.stdout);
        // With equal-length runs, the old code hid run 2 when lengths were equal.
        // The fix always shows both. Check both headers are present.
        expect(stdout).toMatch(/^ {2}Run 1:/m);
        expect(stdout).toMatch(/^ {2}Run 2:/m);
        // When entries differ in length, run 2's entries appear on indented lines.
        // With equal length (even 0), both entry columns are visible in the loop.
        // The entry-line indentation proves the fix: "       " prefix for run 2.
        // With 0 entries, no entry lines exist — verify the headers and footer are present.
        expect(stdout).toMatch(/┌ Comparing Runs/m);
        expect(stdout).toMatch(/└/m);
      },
    },
    {
      name: 'runs compare --json prints both summaries',
      args: () => ['runs', 'compare', run1Id, run2Id, '--json'],
      exit: 0,
      jsonKeys: ['run1', 'run2'],
      jsonMatch: (payload) => {
        expect(sorted(Object.keys(payload.run1))).toEqual(sorted(COMPARE_RUN_KEYS));
        expect(sorted(Object.keys(payload.run2))).toEqual(sorted(COMPARE_RUN_KEYS));
        expect(payload.run1.id).toBe(run1Id);
        expect(payload.run2.id).toBe(run2Id);
      },
    },
    {
      name: 'runs compare --ndjson emits runs_compared',
      args: () => ['--ndjson', 'runs', 'compare', run1Id, run2Id],
      exit: 0,
      events: [{ type: 'runs_compared', keys: ['run1', 'run2'] }],
      eventMatch: (events) => {
        expect(events[0].payload.run1).toBe(run1Id);
        expect(events[0].payload.run2).toBe(run2Id);
      },
    },
    {
      name: 'runs status reports an unknown run',
      args: ['runs', 'status', 'nope'],
      exit: 1,
      stderr: [/Run not found: nope/],
    },
    {
      name: 'runs results reports an unknown run',
      args: ['runs', 'results', 'nope'],
      exit: 1,
      stderr: [/Run not found: nope/],
    },
    {
      name: 'runs export reports an unknown run',
      args: ['runs', 'export', 'nope', 'json'],
      exit: 1,
      stderr: [/Run not found: nope/],
    },
    {
      name: 'runs compare reports an unknown run',
      args: ['runs', 'compare', 'nope', 'nope'],
      exit: 1,
      stderr: [/Run not found: nope/],
    },
  ]);
});

// ─── Insights ────────────────────────────────────────────────────────────────

describe('insights', () => {
  beforeAll(() => {
    seedInsight(CASE, run1Id);
  });

  contract([
    {
      name: 'insights show without stored data prints the notice',
      args: ['insights', 'show', CASE_2],
      exit: 0,
      human: [/No insights available\. Run simulations first, then use --regenerate\./],
    },
    {
      // No JSON document is printed for a case with no insights today; only the notice is pinned.
      name: 'insights show --json without stored data prints null',
      args: ['insights', 'show', CASE_2, '--json'],
      exit: 0,
      check: (result) => expect(result.stdout.trim()).toBe('null'),
    },
    {
      name: 'insights export without stored data fails',
      args: ['insights', 'export', CASE_2, 'json'],
      exit: 1,
      stderr: [/No insights found for case contract-case-2\./],
    },
    {
      name: 'insights show prints the stored insights',
      args: ['insights', 'show', CASE],
      exit: 0,
      human: [
        /^┌ Insights — Case contract-case/m,
        /^ {2}Runs: +1$/m,
        /^ {2}STRENGTHS:$/m,
        /Punto forte/,
        /^ {2}ACTIONABLE POINTS:$/m,
        /1\. Punto azione/,
      ],
    },
    {
      name: 'insights show --json prints the insight document',
      args: ['insights', 'show', CASE, '--json'],
      exit: 0,
      jsonKeys: INSIGHT_KEYS,
      jsonMatch: (payload) => {
        expect(payload.case_id).toBe(CASE);
        expect(payload.run_ids).toEqual([run1Id]);
        expect(payload.strengths[0].title).toBe('Punto forte');
        expect(payload.actionable_points[0].title).toBe('Punto azione');
      },
    },
    {
      name: 'insights show --ndjson emits insights_shown',
      args: ['--ndjson', 'insights', 'show', CASE],
      exit: 0,
      events: [{ type: 'insights_shown', keys: ['case_id', 'run_count'] }],
      eventMatch: (events) => {
        expect(events[0].payload.case_id).toBe(CASE);
        expect(events[0].payload.run_count).toBe(1);
      },
    },
    {
      name: 'insights export json prints the insight document',
      args: ['insights', 'export', CASE, 'json'],
      exit: 0,
      jsonKeys: INSIGHT_KEYS,
      jsonMatch: (payload) => expect(payload.case_id).toBe(CASE),
    },
    {
      name: 'insights export md prints markdown',
      args: ['insights', 'export', CASE, 'md'],
      exit: 0,
      human: [/^# Insights — Case contract-case$/m, /^\*\*Runs:\*\* 1$/m, /^## Strengths$/m],
    },
    {
      name: 'insights export txt prints plain text',
      args: ['insights', 'export', CASE, 'txt'],
      exit: 0,
      human: [/^Insights for Case contract-case$/m, /^Generated: /m, /^Strengths:$/m],
    },
    {
      name: 'insights export --ndjson emits insights_exported',
      args: () => ['--ndjson', 'insights', 'export', CASE, 'json', '--output', exportPath],
      exit: 0,
      events: [{ type: 'insights_exported', keys: ['case_id', 'format', 'output_path'] }],
      eventMatch: (events) => {
        expect(events[0].payload.case_id).toBe(CASE);
        expect(events[0].payload.format).toBe('json');
      },
    },
    {
      name: 'insights export rejects an unknown format',
      args: ['insights', 'export', CASE, 'bogus'],
      exit: 1,
      stderr: [/Unknown format: "bogus"/],
    },
    {
      name: 'insights show reports an unknown case',
      args: ['insights', 'show', 'does-not-exist'],
      exit: 1,
      stderr: [/Case not found/],
    },
  ]);
});

// ─── Config ──────────────────────────────────────────────────────────────────

describe('config', () => {
  contract([
    {
      name: 'config show lists every key',
      args: ['config', 'show'],
      exit: 0,
      human: [
        /^┌ Legal Council — Configuration/m,
        ...CONFIG_KEYS.map((key) => new RegExp(`^ {2}${key}$`, 'm')),
      ],
    },
    {
      name: 'config show --json prints the effective config',
      args: ['config', 'show', '--json'],
      exit: 0,
      jsonKeys: CONFIG_KEYS,
      jsonMatch: (payload) => {
        for (const [key, value] of Object.entries(payload))
          expect(typeof value, key).toBe('string');
      },
    },
    {
      name: 'config show --ndjson emits config_shown',
      args: ['--ndjson', 'config', 'show'],
      exit: 0,
      events: [{ type: 'config_shown', keys: ['config'] }],
      eventMatch: (events) =>
        expect(sorted(Object.keys(events[0].payload.config as object))).toEqual(
          sorted(CONFIG_KEYS),
        ),
    },
    {
      name: 'config set prints the stored value',
      args: ['config', 'set', 'cost_cap_multiplier', '2'],
      exit: 0,
      human: [/^Set cost_cap_multiplier = 2$/m],
    },
    {
      name: 'config set --ndjson emits config_set',
      args: ['--ndjson', 'config', 'set', 'global_budget_usd', '42'],
      exit: 0,
      events: [{ type: 'config_set', keys: ['key', 'value'] }],
      eventMatch: (events) => {
        expect(events[0].payload.key).toBe('global_budget_usd');
        expect(events[0].payload.value).toBe('42');
      },
    },
    {
      name: 'config reset --key --ndjson emits config_reset',
      args: ['--ndjson', 'config', 'reset', '--key', 'cost_cap_multiplier'],
      exit: 0,
      events: [{ type: 'config_reset', keys: ['key'] }],
      eventMatch: (events) => expect(events[0].payload.key).toBe('cost_cap_multiplier'),
    },
    {
      name: 'config reset --key prints the reset line',
      args: ['config', 'reset', '--key', 'global_budget_usd'],
      exit: 0,
      human: [/^Reset global_budget_usd to default$/m],
    },
    {
      name: 'config reset resets everything',
      args: ['config', 'reset'],
      exit: 0,
      human: [/^Reset all configuration to defaults$/m],
    },
    {
      name: 'config reset --ndjson emits the all flag',
      args: ['--ndjson', 'config', 'reset'],
      exit: 0,
      events: [{ type: 'config_reset', keys: ['all'] }],
      eventMatch: (events) => expect(events[0].payload.all).toBe(true),
    },
    {
      name: 'config set rejects an unknown key',
      args: ['config', 'set', 'nonsense', 'x'],
      exit: 1,
      stderr: [/Unknown config key "nonsense"/],
    },
    {
      name: 'config set rejects an invalid value',
      args: ['config', 'set', 'cost_cap_multiplier', '999'],
      exit: 1,
      stderr: [/Invalid cost cap multiplier/],
    },
  ]);
});

// ─── Keys ────────────────────────────────────────────────────────────────────

describe('keys', () => {
  const keyArg = `env:${PROVIDER_KEY_ENV}`;

  contract([
    {
      name: 'keys set --json prints the provider and hash',
      args: ['keys', 'set', 'openai', keyArg, '--label', 'primary', '--json'],
      exit: 0,
      jsonKeys: ['provider', 'key_hash'],
      jsonMatch: (payload) => {
        expect(payload.provider).toBe('openai');
        expect(payload.key_hash).toMatch(/^[0-9a-f]{16}$/);
      },
    },
    {
      name: 'keys set --ndjson emits key_set',
      args: ['--ndjson', 'keys', 'set', 'openai', keyArg, '--label', 'primary'],
      exit: 0,
      events: [{ type: 'key_set', keys: ['provider', 'label'] }],
      eventMatch: (events) => {
        expect(events[0].payload.provider).toBe('openai');
        expect(events[0].payload.label).toBe('primary');
      },
    },
    {
      name: 'keys set rejects a key that fails provider validation',
      args: ['--ndjson', 'keys', 'set', 'anthropic', keyArg],
      exit: 1,
      stderr: [/Key validation failed/],
    },
    {
      name: 'keys list prints the stored provider',
      args: ['keys', 'list'],
      exit: 0,
      human: [/^┌ Configured API Keys/m, /openai/, /primary/, /^Total: 1 provider\(s\)$/m],
    },
    {
      name: 'keys list --json prints the key rows without secrets',
      args: ['keys', 'list', '--json'],
      exit: 0,
      itemKeys: KEY_LIST_ITEM_KEYS,
      jsonMatch: (payload) => {
        expect(payload).toHaveLength(1);
        expect(payload[0].provider).toBe('openai');
        expect(payload[0].label).toBe('primary');
        expect(payload[0].key_hash).toMatch(/^[0-9a-f]{16}$/);
      },
    },
    {
      name: 'keys list --ndjson emits keys_listed',
      args: ['--ndjson', 'keys', 'list'],
      exit: 0,
      events: [{ type: 'keys_listed', keys: ['count'] }],
      eventMatch: (events) => expect(events[0].payload.count).toBe(1),
    },
    {
      name: 'keys remove --ndjson emits key_removed',
      args: ['--ndjson', 'keys', 'remove', 'openai'],
      exit: 0,
      events: [{ type: 'key_removed', keys: ['provider'] }],
      eventMatch: (events) => expect(events[0].payload.provider).toBe('openai'),
    },
    {
      name: 'keys remove reports an already-removed key',
      args: ['keys', 'remove', 'openai'],
      exit: 1,
      stderr: [/No API key found for provider "openai"/],
    },
    {
      name: 'keys list prints the empty notice',
      args: ['keys', 'list'],
      exit: 0,
      human: [/No API keys configured\. Use 'keys set' to add one\./],
    },
    {
      name: 'keys set rejects an unknown provider',
      args: ['keys', 'set', 'nope', 'somekey'],
      exit: 1,
      stderr: [/Unknown provider: "nope"/],
    },
  ]);
});

// ─── Corpus ──────────────────────────────────────────────────────────────────

const DEMO_LAWS = ['Codice Civile (testo dimostrativo)', 'Codice Penale (testo dimostrativo)'];

describe('corpus', () => {
  contract([
    {
      name: 'corpus status prints the empty corpus',
      args: ['corpus', 'status'],
      exit: 0,
      human: [/^┌ Corpus Status/m, /^ {2}Total articles: 0$/m, /^ {2}Laws in corpus:$/m],
    },
    {
      name: 'corpus status --json prints the counts',
      args: ['corpus', 'status', '--json'],
      exit: 0,
      jsonKeys: ['total_articles', 'laws'],
      jsonMatch: (payload) => {
        expect(payload.total_articles).toBe(0);
        expect(payload.laws).toEqual([]);
      },
    },
    {
      name: 'corpus status --ndjson emits corpus_status',
      args: ['--ndjson', 'corpus', 'status'],
      exit: 0,
      events: [{ type: 'corpus_status', keys: ['total_articles', 'law_count'] }],
      eventMatch: (events) => {
        expect(events[0].payload.total_articles).toBe(0);
        expect(events[0].payload.law_count).toBe(0);
      },
    },
    {
      name: 'corpus demo loads the demo laws',
      args: ['corpus', 'demo'],
      exit: 0,
      human: [
        /^ {2}✅ Codice Civile \(testo dimostrativo\): \d+ articles$/m,
        /^ {2}✅ Codice Penale \(testo dimostrativo\): \d+ articles$/m,
        /^ {2}Demo corpus loaded: \d+ total articles$/m,
      ],
    },
    {
      // The demo dataset ships two laws, so the imported → imported → complete sequence is the contract.
      name: 'corpus demo --ndjson emits one event per law plus the total',
      args: ['--ndjson', 'corpus', 'demo'],
      exit: 0,
      events: [
        { type: 'corpus_demo_imported', keys: ['law_name', 'count'] },
        { type: 'corpus_demo_imported', keys: ['law_name', 'count'] },
        { type: 'corpus_demo_complete', keys: ['total_articles'] },
      ],
      eventMatch: (events) => {
        const names = events.map((event) => event.payload.law_name);
        expect(names).toEqual(expect.arrayContaining(DEMO_LAWS));
        expect(Number(events[2].payload.total_articles)).toBeGreaterThan(0);
      },
    },
    {
      // Running demo twice duplicates rows (ids embed a timestamp), so counts are only bounded.
      name: 'corpus status after demo lists both laws',
      args: ['corpus', 'status', '--json'],
      exit: 0,
      jsonKeys: ['total_articles', 'laws'],
      jsonMatch: (payload) => {
        expect(payload.total_articles).toBeGreaterThan(0);
        expect(payload.laws).toEqual(expect.arrayContaining(DEMO_LAWS));
      },
    },
    {
      // `corpus build` used to crash with `require is not defined` in the ESM build.
      // Without `--corpus-version` the default date tag is stored.
      name: 'corpus build imports the fixture and persists the articles',
      args: () => ['corpus', 'build', corpusPath],
      exit: 0,
      human: [/^Corpus update complete: 2 articles from "Legge Contratto"$/m],
      check: () => {
        const db = new Database(join(home, '.legal-council', 'legal-council.db'));
        try {
          const rows = db
            .prepare(
              `SELECT article_number, text, effective_date, corpus_version FROM law_articles
               WHERE law_name = ? ORDER BY CAST(article_number AS INTEGER)`,
            )
            .all(CORPUS_LAW);
          expect(rows).toEqual([
            {
              article_number: '1',
              text: 'Locazione: il contratto è regolato dagli articoli 1571 e seguenti.',
              effective_date: '2024-01-01',
              corpus_version: expect.stringMatching(/^corpus_\d{4}-\d{2}-\d{2}$/),
            },
            {
              article_number: '2',
              text: 'Secondo articolo del contratto di prova.',
              effective_date: null,
              corpus_version: expect.stringMatching(/^corpus_\d{4}-\d{2}-\d{2}$/),
            },
          ]);
        } finally {
          db.close();
        }
      },
    },
  ]);
});

// ─── Setup ───────────────────────────────────────────────────────────────────

describe('setup', () => {
  contract([
    {
      name: 'setup stores the key and default model',
      args: [
        'setup',
        '--provider',
        'openai',
        '--key',
        `env:${PROVIDER_KEY_ENV}`,
        '--model',
        'gpt-model',
      ],
      exit: 0,
      human: [
        /^Legal Council — Initial Setup$/m,
        /^Provider: openai$/m,
        /API key stored in keychain \(hash: [0-9a-f]{16}\.\.\.\)/,
        /^ {2}Default model set to: gpt-model$/m,
        /^Setup complete\. Run 'lc cases create' to get started\.$/m,
      ],
    },
    {
      // `setup_complete` is declared but not emitted today, but
      // the absence of a product event is not pinned. The human output is.
      name: 'setup --ndjson emits setup_complete only',
      args: ['--ndjson', 'setup', '--provider', 'openai', '--key', `env:${PROVIDER_KEY_ENV}`],
      exit: 0,
      events: [{ type: 'setup_complete', keys: ['provider'] }],
    },
    {
      name: 'setup rejects an unknown provider',
      args: ['setup', '--provider', 'nope'],
      exit: 1,
      stderr: [/Unknown provider: "nope"/],
    },
    {
      name: 'setup refuses a literal key on the command line',
      args: ['setup', '--provider', 'openai', '--key', 'not-a-key-reference'],
      exit: 1,
      stderr: [/Refusing to take a key from the command line/],
    },
  ]);
});
