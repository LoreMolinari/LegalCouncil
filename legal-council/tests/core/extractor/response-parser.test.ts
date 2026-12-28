/**
 * Parsing the AI model's extraction reply: code fences around the JSON, and replies an untrusted
 * endpoint can shape to cost time on the server's main thread.
 */

import { describe, it, expect } from 'vitest';
import { parseAiResponse } from '../../../src/core/extractor/response-parser.js';
import type { AiExtractionContext } from '../../../src/types/extractor.js';

const CONTEXT: AiExtractionContext = {
  procedureType: 'civil',
  userRole: 'attore' as AiExtractionContext['userRole'],
  documents: [
    {
      text: 'Contratto di fornitura.',
      documentId: 'doc-1',
      side: 'attore',
      classification: 'claim',
      label: 'Contratto',
      pageCount: 1,
    },
  ],
  outputLanguage: 'it',
};

const JSON_REPLY = '{"facts":[{"statement":"Fatto"}],"issues":[],"timeline":[]}';

describe('parseAiResponse code fences', () => {
  it.each([
    ['plain fence', '```\n' + JSON_REPLY + '\n```'],
    ['json fence', '```json\n' + JSON_REPLY + '\n```'],
    ['spaces after the fence', '```json  \n' + JSON_REPLY + '\n```'],
    ['blank lines after the fence', '```json\n\n\n' + JSON_REPLY + '\n```'],
    ['CRLF after the fence', '```json\r\n' + JSON_REPLY + '\n```'],
  ])('reads the JSON inside a %s', (_shape, raw) => {
    expect(parseAiResponse(raw, CONTEXT).facts[0].statement).toBe('Fatto');
  });

  it('rejects a fence followed by many newlines in linear time', () => {
    const raw = '```' + '\n'.repeat(200_000) + 'x';
    const started = performance.now();
    expect(() => parseAiResponse(raw, CONTEXT)).toThrow();
    expect(performance.now() - started).toBeLessThan(1000);
  }, 60_000);
});
