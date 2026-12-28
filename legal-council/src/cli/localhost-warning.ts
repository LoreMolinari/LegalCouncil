import { localhostProxyWarning } from '../services/localhost-proxy.js';
import { escapeControl } from './format.js';

/** Warn about a `localhost` proxy address. Always on stderr, so JSON and NDJSON stdout stay clean. */
export function warnLocalhostProxy(baseUrl: string): void {
  const warning = localhostProxyWarning(baseUrl);
  if (warning !== undefined) console.error(`WARNING: ${escapeControl(warning)}`);
}
