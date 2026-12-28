import type { NormalizedOutcome } from '../types/domain.js';
import type { Sentenza } from '../types/engine.js';
import type { ChildCheckpoint, ChildStatus, ChildTerminal } from '../types/run-store.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import {
  classifyDispositivo,
  classifyDispositivoRevision2,
  classifyDispositivoRevision3,
  classifyDispositivoRevision4,
} from './outcome-classifier.js';
import type { MachineState } from './state-machine.js';

function sectionsFrom(
  content: string,
  legacy: boolean,
): {
  fatti: string;
  diritto: string;
  motivazione: string;
  dispositivo: string;
} {
  const sections = { fatti: '', diritto: '', motivazione: '', dispositivo: '' };
  const patterns = [
    { key: 'fatti' as const, pattern: /fatti|ex\s*partibus/ },
    { key: 'diritto' as const, pattern: /diritto|considerato\s*che|premesso\s*che/ },
    { key: 'motivazione' as const, pattern: /motivazione|motivi?|ragioni?/ },
    {
      key: 'dispositivo' as const,
      pattern: /dispositivo|per\s*questi\s*motivi|il\s*tribunale\s*pronuncia|decide/,
    },
  ];
  const candidates = patterns
    .map((p) => ({ ...p, match: headingMatch(content, p.pattern, legacy) }))
    .filter((p) => p.match !== null)
    .map((p) => ({ ...p, index: p.match!.index, headingLength: p.match![0].length }))
    .sort((a, b) => a.index - b.index);
  const found: typeof candidates = [];
  for (const candidate of candidates) {
    const previous = found.at(-1);
    if (!previous || candidate.index >= previous.index + previous.headingLength)
      found.push(candidate);
  }
  let last = 0;
  for (let i = 0; i < found.length; i++) {
    const part = found[i];
    const end = found[i + 1]?.index ?? content.length;
    sections[part.key] = content.slice(part.index + part.headingLength, end).trim();
    last = end;
  }
  sections.dispositivo ||= content.slice(last).trim() || 'Simulazione non completata';
  return sections;
}

function headingMatch(content: string, pattern: RegExp, legacy: boolean): RegExpExecArray | null {
  const heading = `(?:${pattern.source})`;
  const original = new RegExp(String.raw`${heading}\s*(?::|\n)`, 'i');
  if (legacy) return original.exec(content);
  const markup = String.raw`(?:\*{1,2}|_{1,2})?`;
  const line = new RegExp(
    String.raw`^[ \t]*(?:#{1,6}[ \t]+)?${markup}${heading}[ \t]*(?::${markup}|${markup}:|(?:\*{1,2}|_{1,2})[ \t]*\r?$|\r?$)[ \t]*`,
    'im',
  );
  return line.exec(content) ?? original.exec(content);
}

/**
 * Revision-1 labels, which missed verbs and negation. Kept only so that histories recorded
 * before the shared classifier still replay to their stored checkpoints.
 */
function legacyStrictOutcome(dispositivo: string): NormalizedOutcome {
  const lower = dispositivo.toLowerCase();
  const yes = [
    'accoglimento',
    'condanna',
    'danneggiato',
    'risarcimento',
    'accertato',
    'riconosciuto',
    'dichiarato',
  ].some((s) => lower.includes(s));
  const no = [
    'rigetto',
    'inammissibile',
    'infondata',
    'non luogo',
    'assoluzione',
    'prosciolto',
    'libero',
  ].some((s) => lower.includes(s));
  return yes && !no ? 'favourable' : no && !yes ? 'unfavourable' : 'partial';
}

/**
 * A partial run must never be presented as a completed decision. The label is oriented to the
 * claim or accusation; readers derive the user's side from the case role.
 */
export function strictSentenza(
  state: MachineState,
  childId: string,
  classify: (dispositivo: string) => NormalizedOutcome = classifyDispositivo,
  legacyHeadings = false,
): Sentenza {
  const phase = [...state.procedure.phases].reverse().find((p) => p.medium === 'ruling');
  const content = phase
    ? Object.entries(state.turnResults[phase.id] ?? {})
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, text]) => text)
        .join('\n\n')
    : '';
  const sections = sectionsFrom(content, legacyHeadings);
  return {
    run_id: childId,
    procedure_id: state.procedure.id,
    ...sections,
    normalized_outcome: state.status !== 'completed' ? 'partial' : classify(sections.dispositivo),
    labelled_simulata: true,
  };
}

/**
 * The terminal a stored finish recorded: current labels, or the revision-4, revision-3,
 * revision-2 or revision-1 labels for older histories.
 */
export function replayStrictTerminal(
  checkpoint: ChildCheckpoint,
  machine: MachineState,
  status: ChildStatus,
  digest: string,
): ChildTerminal {
  const terminal = (classify: (dispositivo: string) => NormalizedOutcome, legacy = true) => ({
    status,
    sentenza: strictSentenza(machine, checkpoint.childId, classify, legacy),
  });
  const recorded = (candidate: ChildTerminal) =>
    strictV2Encode({ ...checkpoint, revision: checkpoint.revision + 1, terminal: candidate })
      .sha256 === digest;
  const current = terminal(classifyDispositivo, false);
  if (recorded(current)) return current;
  for (const classify of [
    classifyDispositivo,
    classifyDispositivoRevision4,
    classifyDispositivoRevision3,
    classifyDispositivoRevision2,
  ]) {
    const candidate = terminal(classify);
    if (recorded(candidate)) return candidate;
  }
  return terminal(legacyStrictOutcome);
}
