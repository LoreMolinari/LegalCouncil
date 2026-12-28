// ─── Turn Resolution ─────────────────────────────────────────────────────────
// Resolves a single turn: selects the agent role, builds the prompt, calls the
// AI provider, and returns the act content.
//
// Prompt layout follows the caching strategy from the spec:
//   (1) Procedure definition (stable)
//   (2) Dossier facts (stable)
//   (3) User-facing variable content (varies per run, per axis)

import {
  type ProcedureDefinition,
  type SimulationProfile,
  type Axis,
  type Dossier,
  type RoleDef,
} from '../types/engine.js';
import { type AgentProvider } from './providers/types.js';
import { ChatCompletionClient, type ChatCompletionOptions } from './chat-completion.js';
import { getActSchema as deriveActSchema, getWordCountHint } from '../core/acts.js';
import { getTierForRole } from '../core/tier.js';
import { UNTRUSTED_DATA_RULE_IT, wrapUntrustedData } from '../core/prompt-data.js';
import type { StatePosition } from './state-machine.js';

// ── Types ────────────────────────────────────────────────────────────────────

interface TurnResolution {
  agentRole: string;
  agentTier: number;
  content: string;
  costUsd: number;
  tokens: { input: number; output: number };
  isAiGenerated: boolean;
  actType: 'written' | 'oral' | 'ruling';
}

/**
 * Options for OpenAICompatibleAgentProvider: the chat-completions client options
 * (documented on ChatCompletionOptions), without JSON mode, which agent turns do not use.
 * Set singleAttempt to opt out of client retries and redirects; it does not guarantee
 * exactly-once execution or prevent retries by a proxy, provider, or custom transport.
 */
export type OpenAICompatibleOptions = Omit<ChatCompletionOptions, 'jsonMode'>;

// ── Prompt Builder ───────────────────────────────────────────────────────────

/**
 * Build the prompt for a turn.
 * Layout is optimized for prompt caching: stable content first.
 */
export function buildTurnPrompt(params: {
  procedure: ProcedureDefinition;
  profile: SimulationProfile;
  axes: Axis[];
  dossier: Dossier;
  role: RoleDef;
  phaseId: string;
  turnAct: string;
  priorActs: Record<string, string>; // { actName → content }
  turnRoundInfo?: { t_minus_days: number; content: string };
  length: 'concise' | 'standard' | 'detailed';
}): string {
  const lines: string[] = [];

  // ── Section 1: Procedure definition (stable, caches well) ──────────────
  lines.push(`# PROCEDURA: ${proceduralLabel(params.procedure)}`);
  lines.push(`Fase: ${params.phaseId}`);
  lines.push(`Atto: ${params.turnAct}`);
  lines.push(`Schema richiesto: ${getActSchema(params.turnAct, params.procedure)}`);
  lines.push('');

  // ── Section 2: Dossier (stable, caches well) ───────────────────────────
  lines.push('# DOSSIER DEL CASO');
  lines.push('## Fatti');
  lines.push(wrapUntrustedData('dossier', params.dossier.facts, { sezione: 'fatti' }));
  lines.push('');
  lines.push('## Questioni legali');
  lines.push(wrapUntrustedData('dossier', params.dossier.issues, { sezione: 'questioni' }));
  lines.push('');
  lines.push('## Timeline');
  lines.push(wrapUntrustedData('dossier', params.dossier.timeline, { sezione: 'timeline' }));
  lines.push('');

  // ── Section 3: Axes (stable within a run, but varies across runs) ──────
  lines.push('# VARIABILITÀ DI SIMULAZIONE');
  for (const axis of params.axes) {
    lines.push(`## ${capitalize(axis.kind)}: ${axis.label} (${axis.effective_value})`);
    lines.push(axis.prompt_fragment);
    lines.push('');
  }

  // ── Section 4: Simulation profile ──────────────────────────────────────
  lines.push('# PROFILO DI SIMULAZIONE');
  lines.push(`Fidelità: ${params.profile.fidelity}`);
  lines.push(`Lunghezza: ${params.length}`);
  lines.push(`Ruolo del giudice: ${params.profile.judge_role}`);
  lines.push(`Contestazione prove: ${params.profile.evidence_contest}`);
  lines.push('');

  const priorEntries = Object.entries(params.priorActs);
  if (priorEntries.length > 0) {
    lines.push(
      priorEntries.some(([name]) => name.includes('/'))
        ? '# ATTI PRECEDENTI'
        : '# ATTI PRECEDENTI IN FASE',
    );
    for (const [actName, content] of priorEntries) {
      lines.push(`## ${actName}`);
      const excerpt = truncateForBudget(content, 3000);
      lines.push(wrapUntrustedData('prior_turn', excerpt, { atto: actName }));
      lines.push('');
    }
  }

  // ── Section 5: Turn-specific instructions (varies) ─────────────────────
  lines.push(`# TUA ISTRUZIONE`);
  lines.push('');
  lines.push(
    `Sei ${params.role.id}. Devi produrre l'atto "${params.turnAct}" nella fase "${params.phaseId}".`,
  );
  lines.push('');

  if (params.turnRoundInfo) {
    lines.push(
      `Questo atto è un'iterazione simultanea: T-${params.turnRoundInfo.t_minus_days} giorni dall'udienza. ` +
        `Contenuto richiesto: ${params.turnRoundInfo.content}.`,
    );
    lines.push('');
  }

  lines.push(getWordCountHint(params.turnAct, params.length));
  lines.push('');
  lines.push("Nota: etichetta ogni output come 'simulata' dove applicabile.");
  lines.push('');

  return lines.join('\n');
}

// ── Act Schema Mapping ───────────────────────────────────────────────────────

/**
 * Map a turn act name to an output schema name.
 * Derives from the acts table; falls back to the procedure's outcome schema
 * for acts with no override (e.g. sentenza).
 */
function getActSchema(turnAct: string, procedure: ProcedureDefinition): string {
  const override = deriveActSchema(turnAct);
  if (override !== null) return override;
  return procedure.outcome.raw;
}

// ── Agent Selection ──────────────────────────────────────────────────────────

/**
 * Select the appropriate agent role and tier for a turn actor.
 * Tier assignment is delegated to the shared tier rule.
 */
function selectAgent(actor: string): { agentRole: string; tier: number } {
  return { agentRole: actor, tier: getTierForRole(actor) };
}

/** System prompt shared by every agent provider. */
export function buildAgentSystemPrompt(role: string, schema: string): string {
  return [
    `Sei un agente di simulazione del processo italiano (Legal Council).`,
    `Ruolo: ${role}`,
    `Schema di output richiesto: ${schema}`,
    'Regole:',
    "- Ogni output è una simulazione. Etichetta come 'simulata'.",
    "- Non usare linguaggio predittivo ('probabilmente', 'forse').",
    '- Non fornire percentuali. Usa linguaggio categoriale.',
    '- Riferisci articoli del codice civile/penale quando rilevante.',
    '- Mantieni il registro giuridico italiano appropriato.',
    `- ${UNTRUSTED_DATA_RULE_IT}`,
    '',
    'EU residency: check provider configuration.',
    'A proxy cannot guarantee where the underlying model runs.',
  ].join('\n');
}

// ── OpenAI-compatible Agent Provider ─────────────────────────────────────────

/**
 * Agent provider for any endpoint that speaks the OpenAI chat-completions API:
 * a LiteLLM proxy, OpenAI itself, or Anthropic's OpenAI-compatible endpoint.
 *
 * Cost per call comes from LiteLLM's `x-litellm-response-cost` header when the
 * endpoint reports it, otherwise from the price table. Models missing from the
 * table get the table's most expensive price, so the run's cost cap still holds.
 */
export class OpenAICompatibleAgentProvider implements AgentProvider {
  private readonly client: ChatCompletionClient;

  constructor(private readonly options: OpenAICompatibleOptions) {
    this.client = new ChatCompletionClient(options);
  }

  getName(): string {
    return `${this.options.label}/${this.options.model}`;
  }

  close(): void {
    // Each call is a standalone HTTP request.
  }

  async callAgent(params: {
    role: string;
    tier: number;
    prompt: string;
    schema?: string;
  }): Promise<{
    content: string;
    isAiGenerated: boolean;
    tokens?: { input?: number; output?: number; total?: number };
    costUsd?: number;
  }> {
    const result = await this.client.complete(
      buildAgentSystemPrompt(params.role, params.schema ?? ''),
      params.prompt,
    );
    return {
      content: result.content,
      isAiGenerated: true,
      tokens: result.usage,
      costUsd: result.costUsd,
    };
  }
}

// ── Turn Resolution ──────────────────────────────────────────────────────────

/**
 * Resolve a single turn end-to-end:
 * 1. Build the prompt
 * 2. Select the agent
 * 3. Call the provider
 * 4. Return the act content
 */
export async function resolveTurn(params: {
  procedure: ProcedureDefinition;
  profile: SimulationProfile;
  axes: Axis[];
  dossier: Dossier;
  statePosition?: StatePosition;
  turn: {
    actor: string | string[];
    act: string;
    schema?: string;
    note?: string;
    guarantee?: string;
  };
  priorActs: Record<string, string>;
  turnRoundInfo?: { t_minus_days: number; content: string };
  provider: AgentProvider;
}): Promise<TurnResolution> {
  const actor = Array.isArray(params.turn.actor) ? params.turn.actor[0] : params.turn.actor;
  const roleDef = params.procedure.roles.find((r) => r.id === actor);
  if (!roleDef) {
    throw new Error(`Unknown actor "${actor}" in procedure "${params.procedure.id}"`);
  }

  const agent = selectAgent(actor);
  const phase = params.statePosition
    ? params.procedure.phases?.[params.statePosition.phaseIndex]
    : undefined;
  const statePhaseId = phase?.id ?? 'unknown';

  const prompt = buildTurnPrompt({
    procedure: params.procedure,
    profile: params.profile,
    axes: params.axes,
    dossier: params.dossier,
    role: roleDef,
    phaseId: statePhaseId,
    turnAct: params.turn.act,
    priorActs: params.priorActs,
    turnRoundInfo: params.turnRoundInfo,
    length: params.profile.length,
  });

  const result = await params.provider.callAgent({
    role: agent.agentRole,
    tier: agent.tier,
    prompt,
    schema: params.turn.schema ?? getActSchema(params.turn.act, params.procedure),
  });

  const actType = params.statePosition
    ? getActType(params.profile, phase?.medium ?? 'written')
    : 'written';

  return {
    agentRole: agent.agentRole,
    agentTier: agent.tier,
    content: result.content,
    costUsd: result.costUsd ?? 0,
    tokens: result.tokens
      ? { input: result.tokens.input ?? 0, output: result.tokens.output ?? 0 }
      : { input: 0, output: 0 },
    isAiGenerated: result.isAiGenerated,
    actType,
  };
}

/**
 * Resolve the transcript act type from the phase medium and simulation profile.
 * Called once during turn resolution; the orchestrator uses the result directly.
 */
function getActType(
  profile: SimulationProfile,
  phaseMedium: string,
): 'written' | 'oral' | 'ruling' {
  if (phaseMedium === 'ruling') return 'ruling';
  if (profile.medium === 'both') return 'written'; // default to written for dual medium
  return profile.medium;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function proceduralLabel(proc: ProcedureDefinition): string {
  return proc.label_it || proc.id;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * Truncate content to stay within token retrieval budget (~3000 chars ≈ 8-13k tokens).
 * Preserves paragraph boundaries.
 */
function truncateForBudget(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;

  // Split by paragraphs and take from the beginning
  const paragraphs = text.split(/\n\n+/);
  let result = '';

  for (const para of paragraphs) {
    if ((result + para).length > maxChars) {
      // A negative end would count from the end of the paragraph and keep most of it.
      result += para.slice(0, Math.max(0, maxChars - result.length - 3)) + '...';
      break;
    }
    result += para + '\n\n';
  }

  return result.trimEnd();
}
