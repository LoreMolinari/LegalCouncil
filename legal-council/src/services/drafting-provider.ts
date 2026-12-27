/**
 * The OpenAI-compatible AI provider for drafting dossiers from case documents. It lives in services/
 * because the endpoint, model and key come from settings (draftingTargetFromSettings); core/extractor
 * depends only on the AiProvider interface, not on the engine's HTTP client.
 */

import {
  buildExtractionPrompt,
  EXTRACTION_SYSTEM_PROMPT,
  type AiProvider,
} from '../core/extractor/orchestrator.js';
import type { AiExtractionContext } from '../types/extractor.js';
import { ChatCompletionClient } from '../engine/chat-completion.js';

/**
 * AI extraction through a provider's OpenAI-compatible chat-completions endpoint. The endpoint,
 * model and key are given by the caller; nothing is read from the environment here.
 */
export class ExtractionProvider implements AiProvider {
  private readonly client: ChatCompletionClient;

  constructor(config: {
    provider: 'openai' | 'anthropic' | 'litellm';
    baseUrl: string;
    model: string;
    apiKey?: string;
  }) {
    this.client = new ChatCompletionClient({
      label: 'AI extraction',
      baseUrl: config.baseUrl,
      model: config.model,
      apiKey: config.apiKey,
      maxTokens: 16384,
      maxTokensField: config.provider === 'openai' ? 'max_completion_tokens' : 'max_tokens',
      jsonMode: config.provider !== 'anthropic',
      // A retry after a long timeout would bill a second unmetered drafting call.
      singleAttempt: true,
    });
  }

  async extract(context: AiExtractionContext): Promise<string> {
    const { content } = await this.client.complete(
      EXTRACTION_SYSTEM_PROMPT,
      buildExtractionPrompt(context),
    );
    return content;
  }
}
