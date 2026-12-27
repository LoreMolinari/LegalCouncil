# Legal Council model-price source audit

**Verified on:** 2026-10-25. Rates are USD per million tokens except cache storage (USD per million cached token-hours). Prices are catalog estimates, not invoice reconciliation. Long-context OpenAI Standard rates were verified using the pricing page's long-context selector: https://developers.openai.com/api/docs/pricing?context-length=long.

## Encoded schedules

| Model                 | Standard rates (input/output; cache read; writes) | Context/date and storage                                                              |
| --------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Claude Opus 5.5       | $4/$20; $0.20; 5m $5, 1h $8                       | Current baseline                                                                      |
| Claude Sonnet 5.5     | $2/$10; $0.10; 5m $2.50, 1h $4                    | Current baseline                                                                      |
| Claude Haiku 4.5      | $1/$5; $0.10; 5m $1.25, 1h $2                     | No tokenizer estimate multiplier                                                      |
| GPT-6 Astra           | $10/$50; $1; 30m $12.50, 12h $25                  | Above 272,000 prompt tokens: $20/$75; $2; $25/$50                                     |
| GPT-6.1 Sol           | $2/$10; $0.10; 30m $2.50, 12h $5                  | Above 272,000 prompt tokens: $4/$15; $0.20; $5/$10                                    |
| GPT-6 Luna            | $0.10/$0.50; $0.01; 30m $0.125, 12h $0.25         | Above 272,000 prompt tokens: $0.20/$0.75; $0.02; $0.25/$0.50                          |
| Gemini 3.1 Pro        | $2/$12; $0.20                                     | Above 200,000 prompt tokens: $4/$18; $0.40; storage $4.50/M token-hours               |
| Gemini 3.8 Flash      | $0.75/$3.75; $0.075                               | Through 2026-12-31; storage $0.50. From 2027-01-01: $1.50/$7.50; $0.15; storage $1.00 |
| Mistral Large 3       | $0.50/$1.50                                       | unchanged                                                                             |
| Mistral Small 4       | $0.15/$0.60                                       | unchanged                                                                             |
| Ollama Qwen3 / Gemma4 | $0/$0                                             | Local provider usage only; excludes hardware/energy                                   |

Context thresholds select exactly one complete rate band using prompt/input tokens; output size does not select a band. Cache writes are separate token classes and storage token-hours are a separate charge. Missing exact write rates conservatively use regular input rates.

## Adapter observability and limitations

The shared OpenAI-compatible chat-completions adapter reads `prompt_tokens`, `completion_tokens`, and documented `usage.prompt_tokens_details.cached_tokens`. The latter is validated as a subset of input. It does not assume native Anthropic or Gemini usage fields survive a gateway and has no trustworthy cache-write-window or cache-storage-duration facts. Consequently runtime calls do not fabricate writes or storage costs. The calculator accepts normalized explicit write and storage facts for future adapters. In AI drafting, a valid LiteLLM `x-litellm-response-cost` is authoritative for the call and catalog components remain explanatory only. A simulation run records the higher of that cost and the catalog estimate.

Claude Opus 5.5 and Sonnet 5.5 have an estimate-only 1.3 input-text multiplier; provider-reported counts and output budgets are never adjusted. Haiku 4.5 has none. Missing usage produces a marked estimate from submitted text and the configured output limit when present.

Each catalog model carries first-party source URLs and a `verifiedOn` date. Anthropic entries cite pricing, the models overview, and model IDs/versioning. OpenAI entries cite the pricing page (long-context selector) and model documentation. Gemini entries cite pricing and model documentation. Each Mistral entry cites its model-specific page and inference pricing. Each Ollama entry cites its model library page and FAQ. URLs establish provenance for the catalog entry; they do not imply automatic updates. Re-audit the catalog when vendor rates change.
