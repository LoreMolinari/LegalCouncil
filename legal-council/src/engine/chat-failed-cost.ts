import { ChatCompletionError } from './chat-stream.js';

/** Only provider-reported amounts are known; no header does not mean a free call. */
export class FailedCallCost {
  private total: number | undefined;

  observe(headers: Headers): void {
    const value = headers.get('x-litellm-response-cost');
    if (value === null || value.trim() === '') return;
    const amount = Number(value);
    if (!Number.isFinite(amount) || amount < 0) return;
    const sum = (this.total ?? 0) + amount;
    // If the sum overflows, either finite component remains a valid lower bound.
    this.total = Number.isFinite(sum) ? sum : Math.max(this.total ?? 0, amount);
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
