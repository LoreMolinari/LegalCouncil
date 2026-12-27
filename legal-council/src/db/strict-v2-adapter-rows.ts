// ── Raw row interfaces (from collectStrictV2RawHistory) ─────────────────────

export type RawJournalRow = {
  root_id: string;
  root_revision: number;
  protocol_version: number;
  operation_id: string;
  operation_type: string;
  generation: number | null;
  child_id: string | null;
  pre_child_revision: number | null;
  post_child_revision: number | null;
  arguments_bytes: Buffer;
  arguments_sha256: string;
  checkpoint_sha256: string | null;
  created_at: string;
};

export type RawOpRow = {
  operation_id: string;
  root_id: string;
  generation: number | null;
  kind: string;
  arguments_bytes: Buffer;
  arguments_sha256: string;
  result_bytes: Buffer;
  result_sha256: string;
};

export type RawCheckpointRow = {
  root_id: string;
  child_id: string;
  child_revision: number;
  checkpoint_bytes: Buffer;
  checkpoint_sha256: string;
};

export type RawCallRow = {
  call_id: string;
  phase: string;
  operation_id: string;
  root_id: string;
  generation: number;
  child_id: string;
  turn_ordinal: number;
  actor_index: number;
  receipt_bytes: Buffer;
  receipt_sha256: string;
};

export type RawCostRow = {
  id: string;
  run_id: string;
  timestamp: string;
  provider: string;
  model: string;
  cost_usd: number;
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
};

export type RawTranscriptRow = {
  id: string;
  run_id: string;
  sequence_number: number | null;
  actor: string;
  act_type: string;
  content: string;
  is_ai_generated: boolean | number;
  phase_id: string | null;
  turn_act: string | null;
  timestamp: string | null;
  created_at: string;
};

export type RawAttemptRow = {
  root_id: string;
  generation: number;
  worker_pid: number | null;
  process_identity: string | null;
  handshake_nonce_id: string;
  state: string;
  started_at: string;
  ended_at: string | null;
};

export type RawRootRow = {
  root_id: string;
  protocol_version: number;
  engine_revision: string;
  launch_origin: string;
  snapshot_bytes: Buffer;
  snapshot_sha256: string;
  full_cap: number;
  root_revision: number;
  active_generation: number | null;
};
