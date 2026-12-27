/**
 * D03 US-D03.50: the plain text paper of the order path (Lieferschein, Auftragsbestätigung) on as many pages as it needs.
 * One page is byte for byte what `buildMinimalPdf` makes, so a paper that fitted before reads the same; more lines used to
 * run off the foot of the page and were lost without a word.
 */

import { buildMinimalPdf, pdfEscape } from './invoice.js';

export interface TextLayout {
  size: number;
  left: number;
  top: number;
  leading: number;
}

/** The last baseline that still stands on the sheet, clear of the edge a printer leaves white. */
const FOOT = 40;

const contentOf = (lines: readonly string[], at: TextLayout): string =>
  lines.map((line, i) => `BT /F1 ${at.size} Tf ${at.left} ${at.top - i * at.leading} Td (${pdfEscape(line)}) Tj ET`).join('\n');

export function buildTextPdf(lines: readonly string[], at: TextLayout): string {
  const perPage = Math.floor((at.top - FOOT) / at.leading) + 1;
  if (lines.length <= perPage) return buildMinimalPdf(contentOf(lines, at), null);
  const pages: string[] = [];
  for (let i = 0; i < lines.length; i += perPage) pages.push(contentOf(lines.slice(i, i + perPage), at));
  // 1 catalog, 2 page tree, 3 font, then a page and its content each.
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    ...pages.flatMap((content, i) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
      `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`,
    ]),
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const at0 = Buffer.byteLength(pdf, 'latin1');
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at0;
  });
  const xref = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  return `${pdf}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
}
