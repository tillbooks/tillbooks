/**
 * D243 R02: a minimal, valid, multi-page text PDF for the count protocol, the Z report and the year dossier.
 * Courier on A4 portrait, `/WinAnsiEncoding` so the umlauts survive (the reason `reports/export.ts` gives), every
 * line placed on a page, "Seite k von n" on each page so a missing page is visible. Not claimed PDF/A.
 */

const PAGE_W = 595;
const PAGE_H = 842;
const MARGIN = 40;
const SIZE = 9;
const LEADING = 12;
const ROWS = Math.floor((PAGE_H - 2 * MARGIN - 20) / LEADING);

function esc(s: string): string {
  // Characters outside latin1 become '?', so the stream stays a valid WinAnsi string.
  const latin = [...s].map((c) => (c.charCodeAt(0) > 0xff ? '?' : c)).join('');
  return latin.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/** The franc amount of integer Rappen, de-CH: 1'234.50. */
export function chf(minor: number): string {
  const neg = minor < 0;
  const abs = Math.abs(Math.trunc(minor));
  const fr = String(Math.trunc(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, "'");
  return `${neg ? '-' : ''}${fr}.${String(abs % 100).padStart(2, '0')}`;
}

/** dd.mm.yyyy of an ISO day. */
export function swissDay(day: string): string {
  return `${day.slice(8, 10)}.${day.slice(5, 7)}.${day.slice(0, 4)}`;
}

export function textPdf(title: string, lines: readonly string[]): Buffer {
  const pages: string[][] = [];
  for (let i = 0; i < Math.max(lines.length, 1); i += ROWS) pages.push(lines.slice(i, i + ROWS) as string[]);
  const n = pages.length;
  const objects: string[] = ['<< /Type /Catalog /Pages 2 0 R >>', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>'];
  const kids: number[] = [];
  pages.forEach((rows, idx) => {
    const ops: string[] = ['BT', `/F1 ${SIZE} Tf`, `${LEADING} TL`, `${MARGIN} ${PAGE_H - MARGIN} Td`];
    rows.forEach((r, i) => {
      if (i > 0) ops.push('T*');
      ops.push(`(${esc(r)}) Tj`);
    });
    ops.push('ET', 'BT', `/F1 ${SIZE - 1} Tf`, `${MARGIN} 24 Td`, `(${esc(`${title}  Seite ${idx + 1} von ${n}`)}) Tj`, 'ET');
    const content = ops.join('\n');
    const contentNo = objects.length + 1;
    objects.push(`<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`);
    const pageNo = objects.length + 1;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentNo} 0 R >>`);
    kids.push(pageNo);
  });
  objects[1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${n} >>`;
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(Buffer.byteLength(body, 'latin1'));
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(body, 'latin1');
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) body += `${String(off).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}
