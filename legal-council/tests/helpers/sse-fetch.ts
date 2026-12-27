/**
 * The SSE fetch double shared by the streaming tests: one response built from the
 * slices (an Error slice aborts the stream). Requests are captured like the other
 * fetch doubles.
 */

interface StreamCall {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/** Builds the SSE wire text from raw event payloads: `data: <event>` per line. */
export function sse(...events: string[]): string {
  return events.map((event) => `data: ${event}\n\n`).join('');
}

/** Fakes the HTTP: one SSE response built from the slices (an Error slice aborts the stream). */
export function streamFetch(
  slices: Array<string | Error>,
  init: { status?: number; headers?: Record<string, string> } = {},
) {
  const captured: StreamCall[] = [];
  const impl = (async (url: string, requestInit: RequestInit) => {
    captured.push({
      url,
      headers: requestInit.headers as Record<string, string>,
      body: JSON.parse(String(requestInit.body)),
    });
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const slice of slices) {
          if (slice instanceof Error) {
            controller.error(slice);
            return;
          }
          controller.enqueue(encoder.encode(slice));
        }
        controller.close();
      },
    });
    return new Response(stream, {
      status: init.status ?? 200,
      headers: { 'content-type': 'text/event-stream', ...init.headers },
    });
  }) as unknown as typeof fetch;
  return { impl, captured };
}
