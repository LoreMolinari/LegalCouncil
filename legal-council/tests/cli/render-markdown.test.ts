import { describe, expect, it } from 'vitest';
import type { Run, Transcript } from '../../src/db/types.js';
import { insightExportContent, runExportContent } from '../../src/cli/render.js';
import type { InsightView } from '../../src/services/insights.js';

const UNTRUSTED =
  '<img src="https://example.test/pixel.png">\n# Not our heading\n![p](https://example.test/p.png)';
const ESCAPED =
  '\\<img src="https://example.test/pixel.png"\\>\n\\# Not our heading\n!\\[p\\](https://example.test/p.png)';

const run = {
  case_id: 'render-case',
  procedure_id: 'civil_ordinary',
  status: 'completed',
} as Run;
const transcript = [
  { actor: 'giudice', act_type: 'ruling', content: UNTRUSTED, is_ai_generated: true },
] as Transcript[];

describe('CLI Markdown exports', () => {
  it('escapes untrusted transcript text and keeps the export’s own headings', () => {
    const content = runExportContent('md', 'render-run', run, transcript)!;
    expect(content).toMatch(/^# Run render-run\n\n> Simulazione:/);
    expect(content).toContain('## Transcript\n\n### giudice [ruling] — sentenza simulata\n\n');
    expect(content).toContain(ESCAPED);
    expect(content).not.toMatch(/[^\\]<img/);
  });

  it('leaves the text and JSON exports verbatim', () => {
    expect(runExportContent('txt', 'render-run', run, transcript)).toContain(UNTRUSTED);
    expect(runExportContent('json', 'render-run', run, transcript)).toContain(
      JSON.stringify(UNTRUSTED),
    );
  });

  it('escapes untrusted insight text', () => {
    const view = {
      run_ids: ['render-run'],
      strengths: [{ title: 'Forza', description: UNTRUSTED }],
      weaknesses: UNTRUSTED,
      generated_at: '2026-01-01T00:00:00Z',
    } as InsightView;
    const content = insightExportContent('md', 'render-case', view)!;
    expect(content).toMatch(/^# Insights — Case render-case\n/);
    expect(content).toContain(`## Strengths\n\nForza\n${ESCAPED}\n\n## Weaknesses\n\n${ESCAPED}`);
    expect(content).not.toMatch(/[^\\]<img/);
    expect(insightExportContent('txt', 'render-case', view)).toContain(UNTRUSTED);
  });
});
