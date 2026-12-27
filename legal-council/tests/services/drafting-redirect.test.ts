import { once } from 'node:events';
import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { ExtractionProvider } from '../../src/services/drafting-provider.js';
import type { AiExtractionContext } from '../../src/types/extractor.js';

describe.each(['openai', 'anthropic', 'litellm'] as const)(
  '%s drafting destination',
  (provider) => {
    it('does not forward document text to a redirect target', async () => {
      let approvedRequests = 0;
      let redirectedRequests = 0;
      const destination = createServer((_request, response) => {
        redirectedRequests += 1;
        response.end(JSON.stringify({ choices: [{ message: { content: '{}' } }] }));
      });
      destination.listen(0, '127.0.0.1');
      await once(destination, 'listening');
      const destinationAddress = destination.address();
      if (!destinationAddress || typeof destinationAddress === 'string') {
        throw new Error('Missing redirect server address');
      }
      const approved = createServer((_request, response) => {
        approvedRequests += 1;
        response.writeHead(307, {
          Location: `http://127.0.0.1:${destinationAddress.port}/chat/completions`,
        });
        response.end();
      });
      approved.listen(0, '127.0.0.1');
      await once(approved, 'listening');
      try {
        const address = approved.address();
        if (!address || typeof address === 'string') throw new Error('Missing server address');
        const extraction = new ExtractionProvider({
          provider,
          baseUrl: `http://127.0.0.1:${address.port}`,
          model: 'test-model',
          apiKey: 'test-key',
        });
        const context: AiExtractionContext = {
          procedureType: 'civil',
          userRole: 'attore',
          documents: [
            {
              text: 'Private case document',
              documentId: 'doc-1',
              side: 'attore',
              classification: 'claim',
              label: 'claim',
              pageCount: 1,
            },
          ],
          outputLanguage: 'it',
        };
        await expect(extraction.extract(context)).rejects.toThrow();
        expect(approvedRequests).toBeGreaterThan(0);
        expect(redirectedRequests).toBe(0);
      } finally {
        await Promise.all([
          new Promise<void>((resolve, reject) =>
            approved.close((error) => (error ? reject(error) : resolve())),
          ),
          new Promise<void>((resolve, reject) =>
            destination.close((error) => (error ? reject(error) : resolve())),
          ),
        ]);
      }
    }, 30000);
  },
);
