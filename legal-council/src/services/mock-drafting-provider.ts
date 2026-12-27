import type { AiProvider } from '../core/extractor/orchestrator.js';
import type { AiExtractionContext } from '../types/extractor.js';

export class MockExtractionProvider implements AiProvider {
  async extract(context: AiExtractionContext): Promise<string> {
    const facts = context.documents.flatMap((document, index) => {
      const text = document.text.trim();
      return text
        ? [{ id: `fact-${index + 1}`, statement: text, sources: [index], confidence: 'medium' }]
        : [];
    });
    return JSON.stringify({
      parties: [],
      facts,
      issues: [],
      timeline: [],
      evidence: [],
      lawReferences: [],
    });
  }
}
