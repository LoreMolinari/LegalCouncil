// DOCX packages with a styles part, for the extractor tests.
import { zipSync } from 'fflate';
import { DocxParser } from '../../../src/core/extractor/docx.js';
import type { DocumentSource, ParseResult } from '../../../src/types/extractor.js';

const SOURCE: DocumentSource = {
  filePath: 'styles.docx',
  format: 'docx',
  sizeBytes: 1,
  side: 'attore',
  classification: 'claim',
};

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const TYPES = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
export const STYLES_TYPE = `${TYPES}styles`;

export function documentXml(body: string): string {
  return `<w:document xmlns:w="${W}"><w:body>${body}</w:body></w:document>`;
}

/** A relationships part with one relationship of this type per target. */
export function relationships(type: string, ...targets: string[]): string {
  const all = targets.map(
    (target, index) =>
      `<Relationship Id="rId${index + 1}" Type="${TYPES}${type}" Target="${target}"/>`,
  );
  return (
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    `${all.join('')}</Relationships>`
  );
}

export function docDefaults(rPr: string): string {
  return `<w:docDefaults><w:rPrDefault>${rPr}</w:rPrDefault></w:docDefaults>`;
}

/** A w:style with this content after its w:basedOn. */
export function style(
  type: 'paragraph' | 'character' | 'table',
  id: string,
  content: string,
  basedOn = '',
  isDefault = false,
): string {
  return (
    `<w:style w:type="${type}" w:styleId="${id}"${isDefault ? ' w:default="1"' : ''}>` +
    `${basedOn && `<w:basedOn w:val="${basedOn}"/>`}${content}</w:style>`
  );
}

/** The parts of a DOCX with this body and these styles. */
export function docxWithStyles(body: string, styles: string) {
  return {
    '_rels/.rels': relationships('officeDocument', 'word/document.xml'),
    'word/document.xml': documentXml(body),
    'word/_rels/document.xml.rels': relationships('styles', 'styles.xml'),
    'word/styles.xml': `<w:styles xmlns:w="${W}">${styles}</w:styles>`,
  };
}

/** Parse an archive, or the parts of one. */
export function parseDocx(docx: Buffer | Record<string, string>): Promise<ParseResult> {
  if (Buffer.isBuffer(docx)) return new DocxParser().parseBytes(SOURCE, docx);
  const parts = Object.entries(docx).map(([name, xml]) => [name, Buffer.from(xml)] as const);
  return new DocxParser().parseBytes(SOURCE, Buffer.from(zipSync(Object.fromEntries(parts))));
}

export async function textOfDocx(docx: Buffer | Record<string, string>): Promise<string> {
  const result = await parseDocx(docx);
  if (result.kind !== 'text') throw new Error(`expected text, got ${result.kind}`);
  return result.text;
}
