/**
 * Escaping for untrusted text (AI output, stored values) placed in a Markdown export. Rendered, the
 * text reads the same, but raw HTML, entities, links and images in it stay inert, and none of its
 * lines can start a heading or quote that would pass for the export's own.
 */
export function escapeMarkdown(text: string): string {
  return (
    text
      .replace(/[\\`<>&[\]]/g, '\\$&')
      // ATX headings, and setext underlines or rules that would turn a line into a heading.
      .replace(/^( {0,3})(#|[=-](?=[ \t=-]*$))/gm, '$1\\$2')
  );
}
