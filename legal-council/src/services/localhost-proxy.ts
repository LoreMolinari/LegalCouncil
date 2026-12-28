/**
 * The one check for a LiteLLM proxy address that uses the name `localhost`. The name covers both
 * 127.0.0.1 and ::1, so a call can reach another program on the same port of the other address.
 * Such an address keeps working; every caller only warns.
 */

/** The same address with 127.0.0.1 as its host, or undefined when the host is not `localhost`. */
export function localhostProxySuggestion(baseUrl: string): string | undefined {
  const text = baseUrl.trim();
  if (!URL.canParse(text)) return undefined;
  const url = new URL(text);
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host !== 'localhost' && !host.endsWith('.localhost')) return undefined;
  url.hostname = '127.0.0.1';
  // An address stored by an earlier version can carry credentials; never repeat them.
  url.username = '';
  url.password = '';
  return text.endsWith('/') ? url.href : url.href.replace(/\/$/, '');
}

/** The warning to show for a proxy address, or undefined when it needs none. */
export function localhostProxyWarning(baseUrl: string): string | undefined {
  const suggestion = localhostProxySuggestion(baseUrl);
  if (suggestion === undefined) return undefined;
  return `The LiteLLM proxy URL uses localhost, which can reach another program listening on the same port of the other loopback address (127.0.0.1 or ::1). That program would receive the case data and the proxy key. Use ${suggestion} instead.`;
}
