import type { UsageBlock } from './chat-usage.js';

// ─── SSE Stream Reader ─────────────────────────────────────────────────────
// Reads a server-sent-events response body and reassembles the completion from
// the deltas, taking the usage from the last chunk that carries one. Kept out of
// chat-completion.ts so the HTTP/retry client and the stream parsing stay under
// the size budget, and so the reader can fail closed on a truncated stream: a
// partial act must never reach cost or persistence.

/**
 * A chat-completions call failed: the endpoint returned an HTTP error (status is set)
 * or a response without a usable completion (status is undefined).
 */
export class ChatCompletionError extends Error {
  /** The endpoint label from the client options. */
  readonly label: string;
  /** HTTP status of the failed response, when the endpoint returned an error status. */
  readonly status?: number;
  /** Provider-reported lower bound only. Undefined does not mean a free call. */
  readonly costUsd?: number;

  constructor(
    label: string,
    message: string,
    status?: number,
    costUsd?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ChatCompletionError';
    this.label = label;
    this.status = status;
    this.costUsd = costUsd;
  }
}

const ERROR_EXCERPT_CHARS = 300;

/** A parsed chat-completions stream chunk. */
interface StreamChunk {
  choices?: Array<{ delta?: { content?: string | null }; finish_reason?: string | null }>;
  usage?: UsageBlock;
  error?: { message?: string };
}

interface StreamState {
  parts: string[];
  usage?: UsageBlock;
  finishReason: string | null;
  sawDone: boolean;
}

export interface StreamedResult {
  content: string;
  usage?: UsageBlock;
  finishReason: string | null;
}

function consumeStreamLine(line: string, state: StreamState, label: string): void {
  if (!line.startsWith('data:')) return;
  const data = line.slice(5).trim();
  if (data === '[DONE]') {
    state.sawDone = true;
    return;
  }
  if (!data) return;
  let chunk: StreamChunk;
  try {
    chunk = JSON.parse(data) as StreamChunk;
  } catch {
    return;
  }
  if (chunk.error) {
    const detail = (chunk.error.message ?? 'unknown error')
      .replace(/\s+/g, ' ')
      .slice(0, ERROR_EXCERPT_CHARS);
    throw new ChatCompletionError(label, `${label} stream error: ${detail}`);
  }
  const choice = chunk.choices?.[0];
  if (typeof choice?.delta?.content === 'string') state.parts.push(choice.delta.content);
  if (choice?.finish_reason) state.finishReason = choice.finish_reason;
  if (chunk.usage) state.usage = chunk.usage;
}

/**
 * Drain one already-ok streamed response to its terminal message and return the
 * reassembled content and usage. Throws a ChatCompletionError when the stream
 * dies mid-way with neither finish_reason nor [DONE], so a truncated act is never
 * recorded. The caller decides whether an empty completion is an error.
 */
export async function readStreamBody(response: Response, label: string): Promise<StreamedResult> {
  if (!response.body) {
    return { content: '', usage: undefined, finishReason: null };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let buffer = '';
  const state: StreamState = { parts, finishReason: null, sawDone: false };

  // The endpoint may split a UTF-8 code point or an SSE line across reads.
  // Keep undecoded bytes in TextDecoder and incomplete text in `buffer`.
  // Process complete lines in order so usage comes from the final usage chunk.
  // A DONE marker is terminal even if the peer leaves the socket open.
  // Cancel that reader after DONE to release the response connection promptly.
  // Some compatible servers omit DONE, but a finish_reason still proves completion.
  // A final unterminated data line is retained when the response closes cleanly.
  // Missing both signals means we may have lost content and must fail closed.
  // In particular, a partial transcript must never reach cost or persistence.
  // Errors already labelled by the adapter remain unchanged for callers.
  // Transport errors receive the same endpoint label as HTTP failures.
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        consumeStreamLine(buffer.slice(0, newline).replace(/\r$/, ''), state, label);
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
      }
      if (state.sawDone) break;
    }
    if (!state.sawDone && buffer.trim() !== '') consumeStreamLine(buffer.trim(), state, label);
    if (state.sawDone) await reader.cancel().catch(() => {});
  } catch (err) {
    if (err instanceof ChatCompletionError) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new ChatCompletionError(label, `${label} stream failed before completion: ${detail}`);
  }

  if (!state.sawDone && state.finishReason === null) {
    throw new ChatCompletionError(label, `${label} stream ended before the completion finished`);
  }
  return { content: state.parts.join(''), usage: state.usage, finishReason: state.finishReason };
}
