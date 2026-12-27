/**
 * The one definition of a loopback host for outbound endpoints (LiteLLM proxy URL, strict
 * provider credential scope): `localhost`, any address in 127.0.0.0/8, and `::1`.
 *
 * Takes a WHATWG URL `hostname` (lowercase, IPv4 shorthand already expanded, IPv6 in brackets);
 * the bare `::1` form is accepted too. Any other name, including `localhost.example` or
 * `127.0.0.1.nip.io`, is not loopback.
 */
export function isLoopbackHost(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '[::1]' || hostname === '::1') return true;
  const octets = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  return octets !== null && octets.slice(1).every((octet) => Number(octet) <= 255);
}
