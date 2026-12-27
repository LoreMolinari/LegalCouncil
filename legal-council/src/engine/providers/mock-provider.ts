import { access } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AgentCallParams, AgentCallResult, AgentProvider } from './types.js';
import { mockTestControlsEnabled } from '../strict-mock-transport.js';

async function waitForTestGate(path: string): Promise<void> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try {
      await access(path);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await sleep(50);
  }
  throw new Error('Mock provider test gate timed out');
}

/** Test-only fault injection. Injected by tests, or read from a test-mode environment. */
export interface MockAgentControls {
  /** Fail this call number (1-based, decimal string as in LC_MOCK_FAIL_AT). */
  failAt?: string;
  /** Before the second call, wait until this file exists (LC_MOCK_TEST_GATE). */
  gate?: string;
}

/** The controls an environment selects; none unless NODE_ENV is `test`. */
function controlsFromEnv(env: NodeJS.ProcessEnv): MockAgentControls {
  if (!mockTestControlsEnabled(env)) return {};
  return { failAt: env.LC_MOCK_FAIL_AT, gate: env.LC_MOCK_TEST_GATE };
}

export class MockAgentProvider implements AgentProvider {
  private calls = 0;
  private readonly failAt: string | undefined;
  private readonly gate: string | undefined;

  constructor(controls: MockAgentControls = controlsFromEnv(process.env)) {
    this.failAt = controls.failAt;
    this.gate = controls.gate;
  }

  getName(): string {
    return 'mock/mock';
  }

  close(): void {}

  async callAgent(params: AgentCallParams): Promise<AgentCallResult> {
    this.calls += 1;
    if (this.failAt === String(this.calls)) {
      throw new Error(`Mock provider injected failure at call ${this.calls}`);
    }
    if (this.gate && this.calls === 2) await waitForTestGate(this.gate);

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
    };
  }
}
