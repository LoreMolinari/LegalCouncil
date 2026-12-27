import { describe, it, expect } from 'vitest';
import {
  ROUTE_DEFINITIONS,
  allowedMethodsFor,
  createRouteTable,
  matchRoute,
  type RouteDefinition,
} from '../../src/api/routes.js';

const ok = () => ({ status: 200, body: { ok: true } });

describe('route table factory', () => {
  it('builds the production table from data, one entry per definition', () => {
    expect(ROUTE_DEFINITIONS.length).toBeGreaterThan(0);
    const table = createRouteTable();
    expect(table).toHaveLength(ROUTE_DEFINITIONS.length);
    expect(matchRoute(table, 'GET', '/api/v1/health').matched?.route.auth).toBe(false);
  });

  it('builds isolated tables that never see each other or the production routes', () => {
    const definitions: RouteDefinition[] = [
      { method: 'GET', path: '/ping/:id', handler: () => ok(), auth: false },
      { method: 'POST', path: '/ping/:id', handler: () => ok() },
    ];
    const isolated = createRouteTable(definitions);
    const found = matchRoute(isolated, 'GET', '/api/v1/ping/a%20b');
    expect(found.matched?.params).toEqual({ id: 'a b' });
    expect(found.matched?.route.auth).toBe(false);
    expect(matchRoute(isolated, 'PUT', '/api/v1/ping/x')).toEqual({ methodMismatch: true });
    expect(allowedMethodsFor(isolated, '/api/v1/ping/x')).toEqual(['GET', 'POST']);

    expect(matchRoute(isolated, 'GET', '/api/v1/health')).toEqual({ methodMismatch: false });
    expect(matchRoute(createRouteTable([]), 'GET', '/api/v1/ping/x')).toEqual({
      methodMismatch: false,
    });
  });

  it('defaults auth to true and raw to false', () => {
    const [entry] = createRouteTable([{ method: 'POST', path: '/x', handler: () => ok() }]);
    expect(entry.auth).toBe(true);
    expect(entry.raw).toBe(false);
  });
});
