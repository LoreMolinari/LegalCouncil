import type { SettingsConfig } from '@/lib/api';

/** Where a launch sends its calls. The server refuses a launch confirmed for another one. */
export interface LaunchDestination {
  provider: string;
  model: string;
  baseUrl: string;
}

const DIRECT_ENDPOINTS: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
};

/** Resolve the endpoint base URL for a configured provider (undefined for unknown providers). */
export function providerBaseUrl(config: SettingsConfig): string | undefined {
  const provider = config.default_provider;
  if (provider === 'mock') return '';
  if (provider === 'litellm') return (config.litellm_base_url ?? '').trim();
  return DIRECT_ENDPOINTS[provider];
}

/** The destination the settings select, computed as the server computes it (services/run-launch.ts). */
export function launchDestinationFor(config: SettingsConfig): LaunchDestination {
  const provider = config.default_provider;
  if (provider === 'mock') return { provider, model: 'mock', baseUrl: '' };
  return { provider, model: config.default_model.trim(), baseUrl: providerBaseUrl(config) ?? '' };
}

/** Identity of a destination, to tell whether an estimate was made for it. */
export function destinationKey(destination: LaunchDestination): string {
  return JSON.stringify([destination.provider, destination.model, destination.baseUrl]);
}
