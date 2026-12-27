import { access } from 'node:fs/promises';
import { isAbsolute, normalize } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { RunSnapshot } from '../types/run-store.js';
import type { AgentCallParams } from './providers/types.js';
import type { StrictBoundTransport, StrictTransportResult } from './strict-worker-contract.js';

function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const actual = Reflect.ownKeys(value);
  return actual.length === keys.length && keys.every((key) => actual.includes(key));
}

function validateMockSettings(snapshot: Readonly<RunSnapshot>): void {
  const provider = snapshot?.provider;
  const pricing = snapshot?.pricing;
  if (
    !exactKeys(provider, [
      'provider',
      'baseUrl',
      'model',
      'maxTokens',
      'maxTokensField',
      'temperature',
      'stream',
      'streamUsage',
      'timeoutMs',
      'extraBody',
      'credentialScope',
    ]) ||
    provider.provider !== 'mock' ||
    provider.baseUrl !== '' ||
    provider.model !== 'mock' ||
    provider.credentialScope !== '' ||
    !exactKeys(provider.extraBody, []) ||
    !Number.isSafeInteger(provider.maxTokens) ||
    provider.maxTokens <= 0 ||
    provider.maxTokens > 1e7 ||
    !['max_tokens', 'max_completion_tokens'].includes(provider.maxTokensField) ||
    (provider.temperature !== null &&
      (!Number.isFinite(provider.temperature) ||
        provider.temperature < 0 ||
        provider.temperature > 2)) ||
    typeof provider.stream !== 'boolean' ||
    typeof provider.streamUsage !== 'boolean' ||
    !Number.isSafeInteger(provider.timeoutMs) ||
    provider.timeoutMs <= 0 ||
    provider.timeoutMs > 86400000 ||
    !exactKeys(pricing, ['version', 'inputUsdPerMillion', 'outputUsdPerMillion']) ||
    pricing.version !== 'token-v1' ||
    pricing.inputUsdPerMillion !== 0 ||
    pricing.outputUsdPerMillion !== 0
  ) {
    throw new Error('Invalid strict mock settings');
  }
}

/**
 * Whether the test-only mock controls (LC_MOCK_FAIL_AT, LC_MOCK_TEST_GATE,
 * LC_MOCK_INTERRUPT_AFTER_TURN) are honoured: only when NODE_ENV is `test`. Vitest sets it and
 * child processes inherit it; the live GUI harness sets it explicitly. A normal invocation
 * ignores the controls, so they cannot fail, pause or interrupt a real run.
 */
export function mockTestControlsEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.NODE_ENV === 'test';
}

export function strictMockTestControls(env: NodeJS.ProcessEnv): Readonly<{
  failAt?: number;
  gate?: string;
  interruptAfterTurn?: number;
}> {
  if (!mockTestControlsEnabled(env)) return Object.freeze({});
  const failAt = env.LC_MOCK_FAIL_AT;
  const gate = env.LC_MOCK_TEST_GATE;
  const interruptAfterTurn = env.LC_MOCK_INTERRUPT_AFTER_TURN;
  if (
    (failAt !== undefined &&
      (failAt.length > 16 ||
        !/^[1-9][0-9]*$/.test(failAt) ||
        !Number.isSafeInteger(Number(failAt)))) ||
    (gate !== undefined &&
      (!gate ||
        gate.length > 4096 ||
        gate.includes('\0') ||
        !isAbsolute(gate) ||
        normalize(gate) !== gate)) ||
    (interruptAfterTurn !== undefined &&
      (interruptAfterTurn.length > 16 ||
        !/^[1-9][0-9]*$/.test(interruptAfterTurn) ||
        !Number.isSafeInteger(Number(interruptAfterTurn))))
  )
    throw new Error('Invalid strict mock test controls');
  return Object.freeze({
    failAt: failAt === undefined ? undefined : Number(failAt),
    gate,
    interruptAfterTurn: interruptAfterTurn === undefined ? undefined : Number(interruptAfterTurn),
  });
}

async function waitForGate(path: string, signal?: AbortSignal): Promise<void> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('Strict mock test gate interrupted');
    try {
      await access(path);
      if (signal?.aborted) throw new Error('Strict mock test gate interrupted');
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await sleep(Math.max(0, Math.min(50, deadline - Date.now())), undefined, { signal });
  }
  throw new Error('Strict mock test gate timed out');
}

export function bindStrictMockTransport(
  snapshot: Readonly<RunSnapshot>,
  controls?: Readonly<{ failAt?: number; gate?: string; signal?: AbortSignal }>,
): StrictBoundTransport {
  validateMockSettings(snapshot);
  let calls = 0;
  return {
    async callOnce(params: AgentCallParams): Promise<StrictTransportResult> {
      calls += 1;
      if (calls === controls?.failAt)
        throw new Error(`Mock provider injected failure at call ${calls}`);
      if (calls === 2 && controls?.gate) await waitForGate(controls.gate, controls.signal);
      const act = /^Atto: (.+)$/m.exec(params.prompt)?.[1] ?? 'atto';
      const phase = /^Fase: (.+)$/m.exec(params.prompt)?.[1] ?? 'procedimento';
      const isDecision = act === 'sentenza' || /^Sentenza_/i.test(params.schema ?? '');
      const penal = /penale/i.test(params.schema ?? '');
      const content = isDecision
        ? [
            'Sentenza simulata',
            'Fatti:',
            'Si esaminano i fatti riportati nel dossier.',
            'Diritto:',
            penal
              ? 'Si applicano le norme del procedimento penale.'
              : 'Si applicano le norme del procedimento civile.',
            'Motivazione:',
            'La decisione è un risultato dimostrativo deterministico, non una valutazione giuridica.',
            'Dispositivo:',
            penal ? "Assoluzione simulata dell'imputato." : 'Accoglimento simulato della domanda.',
          ].join('\n')
        : `Atto simulato: ${act}\nFase: ${phase}\nRuolo: ${params.role}\nContenuto dimostrativo basato sul dossier.`;
      return {
        content,
        isAiGenerated: true,
        tokens: { input: 0, output: 0, total: 0, source: 'estimate' },
        costUsd: 0,
        costComplete: true,
      };
    },
    async drain(): Promise<void> {},
  };
}
