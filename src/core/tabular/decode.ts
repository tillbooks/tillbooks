/**
 * A20 §13.1 (D205): bytes to text for every tabular export TILL reads (a bank CSV, a settlement table, a
 * migration file). Moved here unchanged from `banking/csvStatement.ts`, which re-exports it.
 *
 * A forced encoding wins; else a UTF-8 BOM; else strict UTF-8; else Windows-1252, the legacy single-byte
 * export many Swiss e-banking CSVs still are. Pure: no store, no clock, no `node:fs`.
 */

/** The encodings a caller may force (auto-detection otherwise). */
export const TABULAR_ENCODINGS = ['utf-8', 'windows-1252'] as const;
export type TabularEncoding = (typeof TABULAR_ENCODINGS)[number];

/** The encoding the bytes were read in (`utf-8-bom` when a BOM said so). */
export type DetectedTextEncoding = 'utf-8' | 'utf-8-bom' | 'windows-1252';

/** Bytes to text: a forced encoding, else a UTF-8 BOM, else strict UTF-8, else Windows-1252. */
export function decodeTextBytes(bytes: Uint8Array, forced?: TabularEncoding): { text: string; encoding: DetectedTextEncoding } {
  const bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  if (forced === 'windows-1252') return { text: new TextDecoder('windows-1252').decode(bytes), encoding: 'windows-1252' };
  if (bom) return { text: new TextDecoder('utf-8').decode(bytes.subarray(3)), encoding: 'utf-8-bom' };
  if (forced === 'utf-8') return { text: new TextDecoder('utf-8').decode(bytes), encoding: 'utf-8' };
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), encoding: 'utf-8' };
  } catch {
    return { text: new TextDecoder('windows-1252').decode(bytes), encoding: 'windows-1252' };
  }
}

/**
 * XML entities (the five named ones and numeric `&#NN;` / `&#xHH;`) to characters, in ONE pass, so
 * `&amp;lt;` reads `&lt;` and never `<`. Moved here from `xlsx.ts` so every XML reader shares it (the
 * XLSX workbook and the camt.053/054 parser). A character reference XML forbids (NUL, a C0 control, a surrogate, outside Unicode) reads as nothing;
 * an entity XML does not define (`&nbsp;`) is left as written. Pure.
 */
export function decodeXmlEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|lt|gt|quot|apos|amp);/g, (_, e: string) => {
    if (e === 'lt') return '<';
    if (e === 'gt') return '>';
    if (e === 'quot') return '"';
    if (e === 'apos') return "'";
    if (e === 'amp') return '&';
    const code = e.startsWith('#x') ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
    return isXmlChar(code) ? String.fromCodePoint(code) : '';
  });
}

/** XML 1.0's `Char` production: tab, line feed, carriage return and the Unicode scalars outside C0 and the surrogates. */
function isXmlChar(code: number): boolean {
  return (
    code === 0x9 ||
    code === 0xa ||
    code === 0xd ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff)
  );
}
