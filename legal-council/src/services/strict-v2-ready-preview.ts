import type Database from 'better-sqlite3';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import { environmentKey, isLaunchProvider } from './credentials.js';
import { primeProviderKeys } from './run-providers.js';
import { readConfig } from './settings.js';
import { deriveStrictProviderCredentialScope } from './strict-provider-credential-scope.js';
import { checkStrictV2ConfiguredResume } from './strict-v2-configured-resume-admission.js';
import { adaptVerifiedStrictV2GenerationHistory } from './strict-v2-experimental.js';
import { checkStrictV2MockResume } from './strict-v2-mock-prespawn-admission.js';
import { prepareStrictV2ResumePreview } from './strict-v2-resume-preview.js';

function destination(settings: ReturnType<typeof readConfig>) {
  const provider = settings.default_provider.value;
  const baseUrl =
    provider === 'mock'
      ? ''
      : provider === 'openai'
        ? 'https://api.openai.com/v1'
        : provider === 'anthropic'
          ? 'https://api.anthropic.com/v1'
          : settings.litellm_base_url.value.trim();
  if (!isLaunchProvider(provider)) throw new Error('Strict v2 resume provider unavailable');
  return { provider, baseUrl };
}

export async function prepareStrictV2ReadyPreview(db: Database.Database, rootId: string) {
  if (db.inTransaction) throw new Error('Strict v2 resume preparation requires no transaction');
  const initial = destination(readConfig(db));
  await primeProviderKeys(db, initial.provider);
  return db
    .transaction(() => {
      const current = destination(readConfig(db));
      if (strictV2Encode(initial).json !== strictV2Encode(current).json)
        throw new Error('Strict v2 resume provider changed during preparation');
      const credentialScope = deriveStrictProviderCredentialScope({
        ...current,
        apiKey: environmentKey(current.provider),
      });
      const binding = {
        engineRevision: 'strict-worker-v1' as const,
        pricingVersion: 'token-v1' as const,
        credentialScope,
      };
      const preview = prepareStrictV2ResumePreview(db, rootId, binding);
      let compatible = false;
      if (preview.cleanBoundary) {
        try {
          if (current.provider === 'mock') checkStrictV2MockResume(db, rootId);
          else {
            const { state } = adaptVerifiedStrictV2GenerationHistory(db, rootId, binding);
            const generation = (state.attempts.at(-1)?.generation ?? 0) + 1;
            checkStrictV2ConfiguredResume(db, rootId, generation, binding);
          }
          compatible = true;
        } catch {
          compatible = false;
        }
      }
      return { ...preview, compatible };
    })
    .deferred();
}
