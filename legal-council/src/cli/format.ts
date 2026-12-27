/**
 * Human-readable formatters: transcript, cost estimate and disclaimer text.
 * Pure string builders: they return text and never print.
 */

type ColorKey = 'reset' | 'bold' | 'dim' | 'yellow' | 'green' | 'cyan' | 'gray' | 'bgYellow';

const COLORS: Record<ColorKey, string> = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  yellow: '\x1b[33m',
  green: '\x1b[32m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
  bgYellow: '\x1b[43m',
};

function c(color: ColorKey, text: string): string {
  return `${COLORS[color]}${text}${COLORS.reset}`;
}

/**
 * Make untrusted text (document text, model output) safe to print on a terminal: C0 controls
 * other than newline and tab, DEL and C1 controls become visible `\u{xxxx}` text, so an
 * embedded escape sequence cannot move the cursor, hide text or write the clipboard.
 * A CRLF pair reads as a newline.
 */
export function escapeControl(s: string): string {
  // The negated class matches 0x00-0x1f and 0x7f-0x9f without a control-char range literal,
  // which the no-control-regex rule rejects.
  return s.replace(/\r\n/g, '\n').replace(/[^\x20-\x7e\xa0-\uffff\u{10000}-\u{10ffff}]/gu, (ch) => {
    if (ch === '\n' || ch === '\t') return ch;
    return `\\u{${ch.charCodeAt(0).toString(16).padStart(4, '0')}}`;
  });
}

/**
 * JSON that is safe to print on a terminal. JSON.stringify escapes the C0 controls but leaves DEL
 * and the C1 controls (such as the one-character escape introducer U+009B) as they are.
 */
export function toJson(value: unknown, indent?: number): string {
  return JSON.stringify(value, null, indent).replace(
    /[\x7f-\x9f]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/** The transcript fields the human formatter reads. */
export interface TranscriptEntry {
  sequence_number: number;
  actor: string;
  act_type: string;
  content: string;
  is_ai_generated: boolean;
}

/** Format a transcript for human reading. */
export function formatTranscript(
  entries: TranscriptEntry[],
  options: { showSequence?: boolean; showAiFlag?: boolean } = {},
): string {
  const { showSequence = true, showAiFlag = true } = options;

  if (entries.length === 0) {
    return c('gray', '  (no transcript entries)');
  }

  const lines: string[] = [];
  lines.push(c('bold', '┌ Transcript ─────────────────────────────────'));

  for (const entry of entries) {
    const seq = showSequence ? `#${String(entry.sequence_number).padStart(3, ' ')} ` : '';
    const actor = c('cyan', escapeControl(entry.actor));
    const actType = c('dim', `[${escapeControl(entry.act_type)}]`);
    const aiTag = showAiFlag && entry.is_ai_generated ? c('yellow', ' [AI]') : '';
    lines.push(`  ${seq}${actor} ${actType}${aiTag}`);

    const contentPreview =
      entry.content.length > 120 ? entry.content.slice(0, 120) + '…' : entry.content;
    lines.push(`    ${c('dim', escapeControl(contentPreview))}`);
  }

  lines.push(c('bold', '└─────────────────────────────────────────────'));
  return lines.join('\n');
}

/** Format a cost estimate for display before launch. */
export function formatCostEstimate(
  totalEstimate: number,
  cap: number,
  breakdown: Array<{ role: string; cost_usd: number; turns: number }>,
): string {
  const lines: string[] = [];
  lines.push('');
  lines.push(c('bold', '┌ Stima Costi ────────────────────────────────'));
  lines.push('');

  for (const b of breakdown) {
    const role = c('cyan', b.role);
    const cost = c('yellow', `$${b.cost_usd.toFixed(4)}`);
    lines.push(`  ${role} (${b.turns} turni): ${cost}`);
  }

  lines.push('');
  lines.push(c('bold', `  STIMA TOTALE: ${c('yellow', `$${totalEstimate.toFixed(2)}`)}`));
  lines.push(c('bold', `  CAP CONSIGLIATO: ${c('green', `$${cap.toFixed(2)}`)}`));
  lines.push('');
  lines.push(c('bold', '└───────────────────────────────────────────────'));
  return lines.join('\n');
}

/** Format a disclaimer warning. */
export function formatDisclaimer(version: string, provider: string): string {
  const lines: string[] = [];
  lines.push('');
  lines.push(c('bgYellow', c('bold', '  ⚠ ATTENZIONE — DISCLAIMER ')));
  lines.push('');
  lines.push(c('bold', '  Questa è una simulazione processuale generata da intelligenza'));
  lines.push('  artificiale. Non costituisce parere legale, consulenza giuridica,');
  lines.push("  né sostituisce in alcun modo l'assistenza di un avvocato.");
  lines.push('');
  lines.push('  Le sentenze prodotte sono esplicitamente etichettate come');
  lines.push(c('bold', '  "simulata"') + ' e non hanno valore legale.');
  lines.push('');
  lines.push(`  Versione: ${c('dim', version)}  |  Provider: ${c('dim', provider)}`);
  lines.push('');
  lines.push(c('bold', "  Continuare implica l'accettazione di quanto sopra."));
  lines.push('');
  return lines.join('\n');
}
