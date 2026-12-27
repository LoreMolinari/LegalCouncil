import type Database from 'better-sqlite3';
import { environmentKey, providerWorkerEnvironment } from './credentials.js';
import { validateStrictProviderCredentialScope } from './strict-provider-credential-scope.js';
import { checkStrictV2ConfiguredResumeSettings } from './strict-v2-configured-resume-settings.js';
import { adaptExperimentalPersistedGenerationPricing } from './strict-v2-experimental-pricing.js';

export function checkExperimentalPricedPrespawnInput(
  db: Database.Database,
  binding: { rootId: string; generation: number },
  credentialScope: string,
  inputBound: Readonly<{ tokensPerByte: number; framingTokens: number }>,
): NodeJS.ProcessEnv {
  if (
    !binding ||
    typeof binding.rootId !== 'string' ||
    !binding.rootId ||
    !Number.isSafeInteger(binding.generation) ||
    binding.generation < 2 ||
    typeof credentialScope !== 'string' ||
    !credentialScope ||
    credentialScope.length > 512 ||
    !inputBound ||
    !Number.isSafeInteger(inputBound.tokensPerByte) ||
    inputBound.tokensPerByte < 1 ||
    !Number.isSafeInteger(inputBound.framingTokens) ||
    inputBound.framingTokens < 0
  )
    throw new Error('Invalid priced configured resume input');
  const history = adaptExperimentalPersistedGenerationPricing(db, binding.rootId, {
    engineRevision: 'strict-worker-v1',
    pricingVersion: 'token-v1',
    credentialScope,
  });
  const attempt = history.state.attempts.at(-1);
  if (
    history.state.status !== 'running' ||
    attempt?.generation !== binding.generation ||
    attempt.state !== 'unbound' ||
    history.records.filter((record) => record.generation === binding.generation).length !== 1
  )
    throw new Error('Priced configured resume history incompatible');
  const snapshot = history.state.snapshot;
  checkStrictV2ConfiguredResumeSettings(db, snapshot);
  const provider = snapshot.run.provider;
  const key = environmentKey(provider.provider);
  if (
    !validateStrictProviderCredentialScope(credentialScope, {
      provider: provider.provider,
      baseUrl: provider.baseUrl,
      apiKey: key,
    })
  )
    throw new Error('Priced configured resume credential changed');
  return providerWorkerEnvironment(provider.provider);
}
