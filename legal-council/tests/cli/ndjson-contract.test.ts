// The NDJSON contract is one typed event list, and the CLI call sites agree with it. An event
// name the CLI prints must be declared, and a declared
// event must be printed by some call site, so a dead or undeclared name fails here.

import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { NDJSON_EVENT_TYPES, PROGRESS_EVENT_TYPES } from '../../src/cli/output.js';
import type { ProgressEvent } from '../../src/types/engine.js';

const CLI_DIR = resolve(__dirname, '../../src/cli');

function cliSources(dir: string = CLI_DIR): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return cliSources(full);
    return entry.endsWith('.ts') ? [full] : [];
  });
}

/** Event names passed as string literals to `makeEvent`, `emitEvent` or `emitNdjson`. */
function emittedLiterals(): Set<string> {
  const names = new Set<string>();
  const call = /(?:makeEvent|emitEvent)\(\s*(?:mode,\s*)?'([a-z_]+)'/g;
  for (const file of cliSources()) {
    for (const match of readFileSync(file, 'utf8').matchAll(call)) names.add(match[1]);
  }
  return names;
}

// Compile-time: two unions are equal (both directions assignable).
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

describe('NDJSON contract', () => {
  it('lists each event name once', () => {
    expect(new Set(NDJSON_EVENT_TYPES).size).toBe(NDJSON_EVENT_TYPES.length);
  });

  it('keeps the progress event names in step with the engine', () => {
    const inSync: Same<ProgressEvent['type'], (typeof PROGRESS_EVENT_TYPES)[number]> = true;
    expect(inSync).toBe(true);
    for (const name of PROGRESS_EVENT_TYPES) {
      expect(NDJSON_EVENT_TYPES).toContain(name);
    }
  });

  it('declares every event name the CLI prints', () => {
    const declared = new Set<string>(NDJSON_EVENT_TYPES);
    const undeclared = [...emittedLiterals()].filter((name) => !declared.has(name));
    expect(undeclared).toEqual([]);
  });

  it('has a call site, or the launch progress forwarder, for every declared event', () => {
    const printed = emittedLiterals();
    const runs = readFileSync(join(CLI_DIR, 'runs', 'launch-report.ts'), 'utf8');
    // Progress events are forwarded from the engine by the launch (`emitEvent(mode, event.type, …)`).
    const forwardsProgress = /emitEvent\(\s*mode,\s*event\.type,/.test(runs);
    const unprinted = NDJSON_EVENT_TYPES.filter(
      (name) =>
        !printed.has(name) &&
        !(forwardsProgress && (PROGRESS_EVENT_TYPES as readonly string[]).includes(name)),
    );
    expect(unprinted).toEqual([]);
  });
});
