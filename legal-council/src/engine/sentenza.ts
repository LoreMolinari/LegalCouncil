import type { RunConfig, Sentenza } from '../types/engine.js';
import { classifyDispositivo } from './outcome-classifier.js';
import type { MachineState } from './state-machine.js';

/**
 * Build the simulated judgment from the final ruling phase of a completed run. The label is
 * oriented to the claim or accusation; readers derive the user's side from the case role.
 */
export function buildSentenza(state: MachineState, config: RunConfig): Sentenza {
  // Earlier procedural orders may also have medium=ruling; the final ruling is the decision.
  const decisionPhase = [...state.procedure.phases]
    .reverse()
    .find((phase) => phase.medium === 'ruling');
  let decisionContent = '';
  if (decisionPhase && state.turnResults[decisionPhase.id]) {
    decisionContent = Object.entries(state.turnResults[decisionPhase.id])
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([, content]) => content)
      .join('\n\n');
  }
  const sections = parseSentenzaSections(decisionContent);
  return {
    run_id: config.id,
    procedure_id: config.procedure_id,
    fatti: sections.fatti,
    diritto: sections.diritto,
    motivazione: sections.motivazione,
    dispositivo: sections.dispositivo,
    normalized_outcome: classifyDispositivo(sections.dispositivo),
    labelled_simulata: true,
  };
}

function parseSentenzaSections(content: string): {
  fatti: string;
  diritto: string;
  motivazione: string;
  dispositivo: string;
} {
  const sections = { fatti: '', diritto: '', motivazione: '', dispositivo: '' };
  const patterns: Array<{ key: keyof typeof sections; pattern: RegExp }> = [
    { key: 'fatti', pattern: /(?:fatti|ex\s*partibus)\s*(?::|\n)/i },
    { key: 'diritto', pattern: /(?:diritto|considerato\s*che|premesso\s*che)\s*(?::|\n)/i },
    { key: 'motivazione', pattern: /(?:motivazione|motivi?|ragioni?)\s*(?::|\n)/i },
    {
      key: 'dispositivo',
      pattern:
        /(?:dispositivo|per\s*questi\s*motivi|il\s*tribunale\s*pronuncia|decide)\s*(?::|\n)/i,
    },
  ];
  let lastIndex = 0;
  const sorted = patterns
    .map((section) => ({ ...section, index: content.search(section.pattern) }))
    .filter((section) => section.index !== -1)
    .sort((left, right) => left.index - right.index);
  for (let index = 0; index < sorted.length; index += 1) {
    const section = sorted[index];
    const text = content
      .slice(section.index, index < sorted.length - 1 ? sorted[index + 1].index : content.length)
      .trim();
    const lines = text.split('\n').filter((line) => line.trim());
    sections[section.key] = lines.length > 1 ? lines.slice(1).join('\n').trim() : text;
    lastIndex = index < sorted.length - 1 ? sorted[index + 1].index : content.length;
  }
  if (!sections.dispositivo) {
    sections.dispositivo = content.slice(lastIndex).trim() || 'Simulazione non completata';
  }
  return sections;
}
