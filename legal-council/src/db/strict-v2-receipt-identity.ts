type OperationIdentity = {
  root_id: string;
  generation: number | null;
  kind: string;
  arguments_bytes: Buffer;
  arguments_sha256: string;
};
type JournalIdentity = {
  root_id: string;
  generation: number | null;
  operation_type: string;
  arguments_bytes: Buffer;
  arguments_sha256: string;
};

/** These fields must describe the same durable operation, not merely valid independent blobs. */
export function strictV2OperationMatchesJournal(
  op: OperationIdentity,
  journal: JournalIdentity,
): boolean {
  return (
    op.root_id === journal.root_id &&
    op.generation === journal.generation &&
    op.kind === journal.operation_type &&
    op.arguments_sha256 === journal.arguments_sha256 &&
    op.arguments_bytes.equals(journal.arguments_bytes)
  );
}
