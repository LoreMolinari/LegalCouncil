import { ChatCompletionError } from './chat-stream.js';
import { parseReportedCost } from './reported-cost.js';

/** Only provider-reported amounts are known; no header does not mean a free call. */
export class FailedCallCost {
  private total: number | undefined;

  observe(headers: Headers): void {
    const amount = parseReportedCost(headers.get('x-litellm-response-cost'));
    if (amount !== undefined) this.total = (this.total ?? 0) + amount;
  }

  get known(): number | undefined {
    return this.total;
  }

  rethrow(error: unknown, label: string): never {
    if (this.total === undefined && error instanceof ChatCompletionError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    const status = error instanceof ChatCompletionError ? error.status : undefined;
    throw new ChatCompletionError(label, detail, status, this.total, { cause: error });
  }
}
