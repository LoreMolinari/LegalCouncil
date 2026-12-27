import { describe, expect, it, vi } from 'vitest';
import { createApiClient } from './api';

describe('raw document upload', () => {
  it('sends the file as the body with octet-stream and metadata headers', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ document: { id: 'd1' } }), { status: 201 }),
    );
    const client = createApiClient({
      baseUrl: 'http://127.0.0.1:7411/api/v1',
      getToken: () => 'tok',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const file = new File(['%PDF-1.4 test'], 'contratto di prova.pdf', { type: 'application/pdf' });

    const document = await client.uploadDocumentRaw('case-1', file, {
      side: 'convenuto',
      classification: 'other',
    });

    expect(document).toEqual({ id: 'd1' });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:7411/api/v1/cases/case-1/documents/raw');
    expect(init.method).toBe('POST');
    expect(init.body).toBe(file);
    const headers = init.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/octet-stream');
    expect(headers['X-Document-Filename']).toBe(encodeURIComponent('contratto di prova.pdf'));
    expect(headers['X-Document-Side']).toBe('convenuto');
    expect(headers['X-Document-Classification']).toBe('other');
    expect(headers.Authorization).toBe('Bearer tok');
  });
});
