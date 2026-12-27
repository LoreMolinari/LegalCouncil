/**
 * Shared HTTP doubles for engine tests: the non-streaming `fakeFetch` that
 * mirrors the shape used by `ChatCompletionClient` and
 * `OpenAICompatibleAgentProvider` tests.  Also exports the common
 * `COMPLETION` response shape.
 *
 * The streaming double lives in `sse-fetch.ts`.
 */

interface Captured {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  signal?: unknown;
}

/**
 * Fakes a JSON HTTP response.  Each call returns a fresh `impl` (a
 * `fetch` substitute) and an array capturing every call made through it.
 */
export function fakeFetch(response: {
  status?: number;
  body?: unknown;
  text?: string;
  headers?: Record<string, string>;
}) {
  const captured: Captured[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    captured.push({
      url,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(String(init.body)),
      signal: init.signal,
    });
    const payload = response.text ?? JSON.stringify(response.body ?? {});
    return new Response(payload, { status: response.status ?? 200, headers: response.headers });
  }) as unknown as typeof fetch;
  return { impl, captured };
}

/** Default chat-completion response used by dozens of tests. */
export const COMPLETION = {
  choices: [{ message: { content: 'Atto simulato.' } }],
  usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
};
