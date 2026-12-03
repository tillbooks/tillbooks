/**
 * D234 W6: the Studio's one CSV writer for the Wiederkehrend exports (Serien, Mandate). Semicolon-separated, CRLF,
 * the header row always, a UTF-8 BOM on download so a spreadsheet reads the umlauts.
 */

/**
 * One CSV cell. CSV injection (CWE-1236), the engine's rule (`src/core/reports/export.ts`, `field`): a field a
 * spreadsheet would read as a formula (a lead of = + - @ tab or CR) gets a leading apostrophe and is quoted; a plain
 * integer (every Rappen amount, a negative one too) is never a formula and stays as it is.
 */
export function csvCell(v: unknown): string {
  const text = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(text) && !/^-?\d+$/.test(text)) return `"'${text.replace(/"/g, '""')}"`;
  return /[";\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** The rows (the header first) as one CSV text, every cell through `csvCell`. */
export function csvText(rows: readonly (readonly unknown[])[]): string {
  return rows.map((r) => r.map(csvCell).join(';')).join('\r\n') + '\r\n';
}

/** Hand the text to the browser as a file. jsdom has no createObjectURL: there it is a no-op, the CSV is tested as a string. */
export function downloadCsv(fileName: string, text: string): void {
  if (typeof URL.createObjectURL !== 'function') return;
  const url = URL.createObjectURL(new Blob(['﻿', text], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
}
