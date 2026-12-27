/** Read a call identity without inventing missing worker evidence. */
export function readStrictV2CallIdentity(
  args: Record<string, unknown>,
  call: { actor_index: number; call_id: string } | undefined,
  kind: 'dispatch' | 'success' | 'failure',
): { actorIndex: number; callId: string } {
  const actorIndex = args.actor_index ?? args.actorIndex;
  const callId = args.callId ?? args.call_id;
  if (
    !Number.isSafeInteger(actorIndex) ||
    typeof callId !== 'string' ||
    !callId ||
    (args.actor_index !== undefined &&
      args.actorIndex !== undefined &&
      args.actor_index !== args.actorIndex) ||
    (args.callId !== undefined && args.call_id !== undefined && args.callId !== args.call_id) ||
    (call !== undefined && (call.actor_index !== actorIndex || call.call_id !== callId))
  ) {
    throw new Error(`Incomplete strict v2 record: ${kind} identity`);
  }
  return { actorIndex: Number(actorIndex), callId };
}
