import type Database from 'better-sqlite3';
import { findModelEntry } from '../engine/providers/models.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import type { StrictV2Snapshot } from '../types/strict-v2-history.js';
import { environmentKey } from './credentials.js';
import { runOutputTokens } from './run-providers.js';
import { matchesRetainedProcedure } from './run-setup.js';
import { readConfig } from './settings.js';
import { validateProviderSettings } from './strict-http-settings.js';

export function checkStrictV2ConfiguredResumeSettings(
  db: Database.Database,
  snapshot: StrictV2Snapshot,
): void {
  const provider = snapshot.run.provider;
  const settings = readConfig(db);
  const endpoint =
    provider.provider === 'openai'
      ? 'https://api.openai.com/v1'
      : provider.provider === 'anthropic'
        ? 'https://api.anthropic.com/v1'
        : settings.litellm_base_url.value.trim();
  if (
    !['openai', 'anthropic', 'litellm'].includes(provider.provider) ||
    settings.default_provider.value !== provider.provider ||
    settings.default_model.value.trim() !== provider.model ||
    provider.baseUrl !== endpoint ||
    provider.maxTokens !== runOutputTokens(provider.model) ||
    provider.maxTokensField !==
      (provider.provider === 'openai' ? 'max_completion_tokens' : 'max_tokens') ||
    provider.temperature !== null ||
    provider.timeoutMs !== 600000 ||
    strictV2Encode(provider.extraBody).json !==
      strictV2Encode(findModelEntry(provider.model)?.runRequest?.extraBody ?? {}).json ||
    strictV2Encode(snapshot.run.pricing).json !== strictV2Encode(snapshot.pricing).json ||
    !matchesRetainedProcedure(snapshot.run)
  )
    throw new Error('Strict v2 configured resume history incompatible');
  validateProviderSettings(snapshot.run, environmentKey(provider.provider));
}
