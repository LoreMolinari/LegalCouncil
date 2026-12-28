/**
 * The shape of an API route: its handler context, its reply and the definition every route is
 * written as. Shared by the route modules, so none of them imports the table that collects them.
 */

import type Database from 'better-sqlite3';
import type { IncomingMessage } from 'node:http';
import type { LaunchRegistry } from '../services/launch-registry.js';

export interface RouteContext {
  db: Database.Database;
  registry: LaunchRegistry;
  params: Record<string, string>;
  query: URLSearchParams;
  /** The bearer token, for the /health challenge proof. */
  token: string;
  req: IncomingMessage;
  log: (message: string) => void;
  readBody(): Promise<Record<string, unknown>>;
  readRaw(): Promise<Buffer>;
}

type Reply =
  | { status: number; body: unknown }
  | { status: number; text: string; contentType: string; filename?: string }
  | { status: number; binary: Buffer; contentType: string; filename: string };

export type Handler = (ctx: RouteContext) => Promise<Reply> | Reply;

/** One route as written in ROUTE_DEFINITIONS; `path` is relative to /api/v1. */
export interface RouteDefinition {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  handler: Handler;
  auth?: boolean;
  /** Body is raw bytes (application/octet-stream) instead of JSON. */
  raw?: boolean;
  /** Largest JSON body this route reads. Defaults to MAX_JSON_BODY_BYTES (routes.ts). */
  maxBodyBytes?: number;
}

export function route(
  method: RouteDefinition['method'],
  path: string,
  handler: Handler,
  options: { auth?: boolean; raw?: boolean; maxBodyBytes?: number } = {},
): RouteDefinition {
  return { method, path, handler, ...options };
}
