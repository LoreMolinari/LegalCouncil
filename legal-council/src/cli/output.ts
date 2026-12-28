/**
 * Output module — the output-mode rule and the NDJSON emitter.
 *
 * One rule for every command: `--json` prints one JSON document, `--ndjson`
 * prints events only, and a command may support either, both, or neither. A command never
 * prints a JSON document and an event on the same stream. Human text is printed only in
 * human mode.
 */

import process from 'node:process';
import type { Command } from 'commander';
import { toJson } from './format.js';

// ─── NDJSON contract ─────────────────────────────────────────────────────────

/** Progress events a launch streams: the engine's `ProgressEvent` types, forwarded as-is. */
export const PROGRESS_EVENT_TYPES = [
  'phase_start',
  'turn_start',
  'turn_complete',
  'run_stopped',
  'run_errored',
  'cap_reached',
] as const;
type ProgressEventType = (typeof PROGRESS_EVENT_TYPES)[number];

/** Payload of a progress event (the engine's progress fields, plus the event type). */
interface ProgressPayload {
  type: ProgressEventType;
  run_id: string;
  phase_id?: string;
  turn_act?: string;
  current_spend?: number;
  cap?: number;
  /** Redacted error message on `run_errored` events. */
  error?: string;
}

/**
 * The NDJSON contract: every event name the CLI can print, with its payload. This is the one
 * list of event types; an event name that is not a key here cannot be emitted (type error),
 * and `tests/cli/ndjson-contract.test.ts` checks the call sites against it.
 */
interface NdjsonPayloads {
  disclaimer_shown: { version: string; provider: string; shown: boolean };
  setup_complete: { provider: string };
  version_shown: { version: string; json?: boolean };
  database_initialized: { schema_version: number };
  case_created: {
    case_id: string;
    procedure_type: string;
    role: string;
    start_date: string;
    created_at: string;
  };
  document_uploaded: {
    case_id: string;
    document_id: string;
    filename: string;
    file_path: string;
    side: string;
    classification: string;
    size_bytes: number;
    warnings: string[];
  };
  dossier_draft: {
    case_id: string;
    facts_length: number;
    issues_length: number;
    timeline_length: number;
  };
  dossier_reviewed: { case_id: string; finalized: boolean };
  dossier_finalized: { case_id: string };
  cases_listed: { count: number };
  run_created: {
    run_id: string;
    case_id: string;
    procedure_id: string;
    n_runs: number;
    cost_estimate_usd: number;
    cost_cap_usd: number;
  };
  run_started: { run_id: string; case_id: string; procedure_id: string; cost_cap_usd: number };
  phase_start: ProgressPayload;
  turn_start: ProgressPayload;
  turn_complete: ProgressPayload;
  run_stopped: ProgressPayload;
  cap_reached: ProgressPayload;
  run_errored: ProgressPayload | { run_id: string; error: string };
  run_completed: { run_id: string; status: string; total_runs: number; total_spend_usd: number };
  run_status: { run_id: string; status: string };
  run_results: { run_id: string; transcript_count: number };
  run_exported: { run_id: string; format: string; output_path?: string; entry_count: number };
  sentenza: {
    run_id: string;
    procedure_id: string;
    fatti: string;
    diritto: string;
    motivazione: string;
    dispositivo: string;
    normalized_outcome: string;
    labelled_simulata: boolean;
    total_spend_usd: number;
  };
  cost_event: {
    timestamp: string;
    provider: string;
    model: string;
    cost_usd: number;
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
  };
  runs_compared: { run1: string; run2: string };
  insights_shown: { case_id: string; run_count: number };
  insights_exported: { case_id: string; format: string; output_path?: string };
  corpus_built: { source: string; imported: number; version: string; law_name: string };
  corpus_status: { total_articles: number; law_count: number };
  corpus_demo_clear: Record<string, never>;
  corpus_demo_imported: { law_name: string; count: number };
  corpus_demo_complete: { total_articles: number };
  demo_seeded: {
    case_type: string;
    case_id: string;
    run_id: string;
    procedure_id: string;
    reused: boolean;
  };
  keys_listed: { count: number };
  key_set: { provider: string; label?: string };
  key_removed: { provider: string };
  config_shown: { config: unknown };
  config_set: { key: string; value: string };
  config_reset: { key: string } | { all: true };
  cli_error: { error: string; kind?: string };
  /** A transcript entry consumed by the room following protocol. */
  transcript_entry: {
    id: string;
    run_id: string;
    sequence: number;
    actor: string;
    act_type: string;
    content: string;
    is_ai_generated: boolean;
    phase_id: string;
    turn_act: string;
    timestamp: string;
    seat: string;
  };
  /** Room session lifecycle events. */
  attach_started: { run_id: string };
  room_owned: { run_id: string };
  room_foreign: { run_id: string };
  stop_requested: { run_id: string };
  final_status: { run_id: string; status: string };
  stream_ended: { run_id: string };
  ndjson_ended: { message: string };
}

/** Every event name of the NDJSON contract. */
type NdjsonEventType = keyof NdjsonPayloads;

/** The event names, as a runtime list (kept complete by the type check below). */
export const NDJSON_EVENT_TYPES = [
  'disclaimer_shown',
  'setup_complete',
  'version_shown',
  'database_initialized',
  'case_created',
  'document_uploaded',
  'dossier_draft',
  'dossier_reviewed',
  'dossier_finalized',
  'cases_listed',
  'run_created',
  'run_started',
  'phase_start',
  'turn_start',
  'turn_complete',
  'run_stopped',
  'cap_reached',
  'run_errored',
  'run_completed',
  'run_status',
  'run_results',
  'run_exported',
  'sentenza',
  'cost_event',
  'runs_compared',
  'insights_shown',
  'insights_exported',
  'corpus_built',
  'corpus_status',
  'corpus_demo_clear',
  'corpus_demo_imported',
  'corpus_demo_complete',
  'demo_seeded',
  'keys_listed',
  'key_set',
  'key_removed',
  'config_shown',
  'config_set',
  'config_reset',
  'cli_error',
  'transcript_entry',
  'attach_started',
  'room_owned',
  'room_foreign',
  'stop_requested',
  'final_status',
  'stream_ended',
  'ndjson_ended',
] as const satisfies readonly NdjsonEventType[];

/** Fails to compile when a contract event is missing from `NDJSON_EVENT_TYPES`. */
const everyEventListed: Exclude<NdjsonEventType, (typeof NDJSON_EVENT_TYPES)[number]> extends never
  ? true
  : never = true;
void everyEventListed;

/** One NDJSON line: an event of type `K` with its payload. */
export interface NdjsonEvent<K extends NdjsonEventType = NdjsonEventType> {
  timestamp: string;
  type: K;
  is_ai_generated: boolean;
  payload: NdjsonPayloads[K];
}

/** Create an NDJSON event. */
function makeEvent<K extends NdjsonEventType>(
  type: K,
  payload: NdjsonPayloads[K],
  isAiGenerated = false,
): NdjsonEvent<K> {
  return {
    timestamp: new Date().toISOString(),
    type,
    is_ai_generated: isAiGenerated,
    payload,
  };
}

/** Write a single NDJSON event to stdout. */
function emitNdjson(event: NdjsonEvent): void {
  process.stdout.write(toJson(event) + '\n');
}

/** Flush and close the NDJSON emitter. */
export function flushNdjson(): void {
  emitNdjson(makeEvent('ndjson_ended', { message: 'NDJSON stream ended.' }));
}

// ─── Output mode ─────────────────────────────────────────────────────────────

export type OutputMode = 'human' | 'json' | 'ndjson';

/**
 * The stdout mode of one command. `--ndjson` wins when both flags are given; the global
 * `--ndjson` (before the subcommand) and the command's own `--ndjson` are the same flag.
 */
export function outputMode(
  program: Command,
  flags: { json?: boolean; ndjson?: boolean } = {},
): OutputMode {
  if (program.opts().ndjson || flags.ndjson) return 'ndjson';
  if (flags.json) return 'json';
  return 'human';
}

/** Print one JSON document (json mode only). */
export function printDocument(mode: OutputMode, document: unknown): void {
  if (mode === 'json') console.log(toJson(document, 2));
}

/** Print human lines (human mode only). */
export function printLines(mode: OutputMode, lines: readonly string[]): void {
  if (mode === 'human') console.log(lines.join('\n'));
}

/** Emit one event (ndjson mode only). */
export function emitEvent<K extends NdjsonEventType>(
  mode: OutputMode,
  type: K,
  payload: NdjsonPayloads[K],
  isAiGenerated = false,
): void {
  if (mode === 'ndjson') emitNdjson(makeEvent(type, payload, isAiGenerated));
}
