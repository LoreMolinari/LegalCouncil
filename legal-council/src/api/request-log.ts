/** One JSON line on stderr per finished request, with identifiers redacted. */

import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { redactForStorage } from '../core/redact.js';
import { matchRoute, type RouteTable } from './routes.js';

/** Decoded first, so a percent-encoded home path or key is redacted too. */
function loggedPath(pathname: string): string {
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    /* logged as sent */
  }
  return redactForStorage(decoded);
}

export function logRequest(
  req: IncomingMessage,
  res: ServerResponse,
  routes: RouteTable,
  startTime: bigint,
): void {
  const pathname = (req.url ?? '/').split('?')[0];
  try {
    const elapsedMs = Number(process.hrtime.bigint() - startTime) / 1_000_000;
    const match = matchRoute(routes, req.method ?? 'GET', pathname);
    const entry: Record<string, unknown> = {
      reqId: randomUUID(),
      method: req.method ?? 'GET',
      route: match.matched ? match.matched.route.path : loggedPath(pathname),
      status: res.statusCode ?? 500,
      duration: Math.round(elapsedMs),
    };
    if (match.matched && match.matched.params) {
      const caseId = extractIdFromParams(match.matched.params, 'caseId');
      const runId = extractIdFromParams(match.matched.params, 'runId');
      if (caseId) entry.caseId = redactForStorage(caseId);
      if (runId) entry.runId = redactForStorage(runId);
    }
    writeLogEntry(entry);
  } catch {
    // matchRoute may throw for unmatched paths; log best-effort.
    writeLogEntry({
      reqId: randomUUID(),
      method: req.method ?? 'GET',
      route: loggedPath(pathname),
      status: res.statusCode ?? 500,
      duration: Math.round(Number(process.hrtime.bigint() - startTime) / 1_000_000),
    });
  }
}

/** JSON escapes C0 controls only; some terminals also act on DEL and the C1 range. */
function writeLogEntry(entry: Record<string, unknown>): void {
  const line = JSON.stringify(entry).replace(
    /[\x7f-\x9f]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  process.stderr.write(`${line}\n`);
}

function extractIdFromParams(
  params: Record<string, string>,
  paramName: 'caseId' | 'runId',
): string | undefined {
  if (paramName in params) return params[paramName];
  for (const [, value] of Object.entries(params)) {
    if (typeof value === 'string' && value.startsWith(paramName === 'caseId' ? 'case-' : 'run-')) {
      return value;
    }
  }
  return undefined;
}
