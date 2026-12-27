/**
 * F01's renderers (§4, §8): CSV (RFC-4180, UTF-8 with BOM) and PDF (a report header plus the rows),
 * and the money/date formatting rules that keep a figure faithful to its source.
 *
 * MONEY IS INTEGER RAPPEN END TO END (P2). A value arrives from a source as an integer and is
 * formatted exactly once at output; it is NEVER parsed back into a float. The CSV artifact stays
 * MACHINE-NEUTRAL (raw integer Rappen, ISO-8601 dates, the column keys as its header) so a re-import
 * round-trips regardless of the viewer's locale (P11); the PDF is the human artifact and formats money
 * de-CH style (1'234.50) and days as 24.12.2026.
 *
 * These are pure functions of (columns, rows): no clock, no store, no locale global. The caller passes
 * the resolved column list and the projected rows, so the same input renders byte-identically every
 * time, which is what makes a replayed `idempotency_key` return the same artifact (§H-IDEMPOTENT).
 */

import type { ColumnType } from './enums.js';
import { PAGE_HEIGHT, PAGE_WIDTH } from '../sales/sheet/model.js';
import type { SheetOp, SheetPage } from '../sales/sheet/model.js';
import { drawSheetPdf } from '../sales/sheet/pdf.js';
import { printable, textWidth, wrap } from '../sales/sheet/text.js';

export interface RenderColumn {
  readonly key: string;
  readonly label: string;
  readonly type: ColumnType;
}

export interface RenderInput {
  readonly columns: readonly RenderColumn[];
  readonly rows: readonly Record<string, unknown>[];
  /** Header block for the PDF (and ignored by CSV, which stays machine-neutral). */
  readonly meta: {
    readonly workspaceName: string;
    readonly reportName: string;
    readonly filterSummary: string;
    /** Printed as given; a list says it as a person reads it («24.12.2026, 09:15»). */
    readonly ranAt: string;
  };
  /** The de-CH empty-result line for the PDF when there are no rows. */
  readonly emptyLabel: string;
}

const MONEY_TYPES: ReadonlySet<ColumnType> = new Set(['money']);

/** Format an integer Rappen value de-CH: thousands with `'`, two decimals. Never a float parse. */
export function formatMoneyMinor(minor: number): string {
  const neg = minor < 0;
  const abs = Math.abs(Math.trunc(minor));
  const francs = Math.trunc(abs / 100);
  const rappen = abs % 100;
  const grouped = String(francs).replace(/\B(?=(\d{3})+(?!\d))/g, "'");
  return `${neg ? '-' : ''}${grouped}.${String(rappen).padStart(2, '0')}`;
}

/** The machine-neutral cell for CSV: money stays raw integer Rappen, everything else is its string. */
function csvCell(value: unknown, type: ColumnType): string {
  if (value === null || value === undefined) return '';
  if (MONEY_TYPES.has(type)) {
    return typeof value === 'number' ? String(Math.trunc(value)) : String(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) return value.join('|');
  return String(value);
}

/** The human cell for PDF: money is formatted, everything else is its string. */
function humanCell(value: unknown, type: ColumnType): string {
  if (value === null || value === undefined) return '';
  if (MONEY_TYPES.has(type)) {
    return typeof value === 'number' ? formatMoneyMinor(value) : String(value);
  }
  if (typeof value === 'boolean') return value ? 'ja' : 'nein';
  if (Array.isArray(value)) return value.join(', ');
  return String(value);
}

/**
 * RFC-4180 field quoting: wrap in double quotes and double any embedded quote when needed. D234 W4: and DEFUSED
 * against CSV injection (CWE-1236), the rule of `src/core/reports/export.ts`: a field a spreadsheet reads as a
 * formula (a lead of `=`, `+`, `-`, `@`, tab or CR) gets a leading apostrophe and is quoted; a plain integer (every
 * Rappen column, negative ones too) is never a formula and stays exactly as it is, so the money re-imports.
 */
export function csvField(raw: string): string {
  if (/^[=+\-@\t\r]/.test(raw) && !/^-?\d+$/.test(raw)) return `"'${raw.replace(/"/g, '""')}"`;
  if (/[",\r\n]/.test(raw)) return `"${raw.replace(/"/g, '""')}"`;
  return raw;
}

/**
 * Render CSV, RFC-4180, UTF-8 with a BOM so spreadsheet apps read the umlauts correctly. CRLF line
 * endings (the RFC's record separator). Header row = the column KEYS, so the artifact re-imports.
 */
export function renderCsv(input: RenderInput): Buffer {
  const lines: string[] = [];
  lines.push(input.columns.map((c) => csvField(c.key)).join(','));
  for (const row of input.rows) {
    lines.push(input.columns.map((c) => csvField(csvCell(row[c.key], c.type))).join(','));
  }
  const body = lines.join('\r\n') + '\r\n';
  return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body, 'utf8')]);
}

// --- PDF -----------------------------------------------------------------------------------------

const MARGIN = 40;
const WIDTH = PAGE_WIDTH - 2 * MARGIN;
const TOP = 44;
/** The last line a row may reach; the page number stands below it. */
const BOTTOM = PAGE_HEIGHT - 48;
const GAP = 10;
const DIM = 0.35;
/** The least a text column gets beside figures, in points. */
const NARROWEST = 24;
/** How wide the name of a figure column may make it, in letter heights; a longer name wraps. */
const NAME_WIDEST = 9;
const RIGHT_TYPES: ReadonlySet<ColumnType> = new Set(['money', 'number']);

/** A cell as a person reads it: a calendar day as «24.12.2026», money as «1'234.50», everything else as it is. */
export function shownCell(value: unknown, type: ColumnType): string {
  const cell = humanCell(value, type);
  const day = type === 'date' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(cell) : null;
  return day === null ? cell : `${day[3]}.${day[2]}.${day[1]}`;
}

const sum = (list: readonly number[]): number => list.reduce((a, b) => a + b, 0);

/**
 * The columns' widths: each what its longest cell needs. Where the page is too narrow, a figure and a day keep theirs
 * (`least`), or a number would be read as two, and the widest texts give way to one common width. Nothing is cut: a text
 * that is wider wraps. `least` is null for a text.
 */
function columnWidths(natural: readonly number[], least: readonly (number | null)[], room: number): number[] {
  if (sum(natural) <= room) return [...natural];
  const kept = sum(least.map((w) => w ?? 0));
  const texts = least.filter((w) => w === null).length;
  // More figures than a page takes even in the smallest letters: then all give way.
  const keep = kept + texts * NARROWEST <= room;
  let left = keep ? room - kept : room;
  const out = natural.map((_, i) => (keep ? least[i] ?? 0 : 0));
  const open = natural.map((w, i) => ({ w, i })).filter(({ i }) => !(keep && least[i] !== null)).sort((a, b) => a.w - b.w);
  open.forEach(({ w, i }, k) => {
    out[i] = Math.min(w, left / (open.length - k));
    left -= out[i]!;
  });
  return out;
}

/**
 * The list as a PDF: as many pages as it needs, the column names on each, figures under each other at the right edge, a
 * long text on more lines, and «Seite 2 von 3» at the foot. Drawn by the invoice sheet's writer
 * (`src/core/sales/sheet/pdf.ts`), so a name Helvetica has no letters for («Łukasz») is printed as it is written.
 */
export function renderPdf(input: RenderInput): Buffer {
  const pages: SheetOp[][] = [];
  let ops: SheetOp[] = [];
  let y = 0;
  const text = (value: string, x: number, size: number, over: { bold?: boolean; gray?: number; right?: boolean } = {}, at = y): void => {
    if (value === '') return;
    const bold = over.bold === true;
    const width = textWidth(value, size, bold);
    ops.push({ op: 'text', x: over.right === true ? x - width : x, y: at, size, bold, gray: over.gray ?? 0, text: value, width });
  };
  const rule = (at: number, gray: number): void => {
    ops.push({ op: 'rule', x1: MARGIN, y1: at, x2: MARGIN + WIDTH, y2: at, thickness: 0.5, gray });
  };

  const { columns, meta } = input;
  const heads = columns.map((c) => printable(c.label));
  const cells = input.rows.map((row) => columns.map((c) => printable(shownCell(row[c.key], c.type))));
  // Many columns get smaller letters before they get many lines.
  const inCells = columns.map((_, i) => {
    let w = 0;
    for (const row of cells) for (const part of row[i]!.split('\n')) w = Math.max(w, textWidth(part, 1));
    return w;
  });
  const names = heads.map((h) => textWidth(h, 1, true));
  const widest = inCells.map((w, i) => Math.max(w, names[i]!));
  const natural = (size: number): number[] => widest.map((w) => w * size + 0.01);
  const room = WIDTH - GAP * Math.max(0, columns.length - 1);
  const whole = columns.map((c) => RIGHT_TYPES.has(c.type) || c.type === 'date');
  const least = (size: number): (number | null)[] => inCells.map((w, i) => (whole[i] ? Math.max(w, Math.min(names[i]!, NAME_WIDEST)) * size + 0.01 : null));
  const figures = (s: number): number => sum(least(s).map((w) => w ?? NARROWEST));
  const size = [9, 8, 7].find((s) => sum(natural(s)) <= room) ?? (columns.length > 8 ? [7, 6, 5] : [8, 7, 6, 5]).find((s) => figures(s) <= room) ?? 5;
  const widths = columnWidths(natural(size), least(size), room);
  const leading = size + 3.5;
  const at: number[] = [];
  widths.reduce((x, w, i) => ((at[i] = x), x + w + GAP), MARGIN);

  const table = (row: readonly string[], bold: boolean): string[][] => row.map((cell, i) => wrap(cell, widths[i]!, size, bold));
  const height = (lines: readonly string[][]): number => Math.max(1, ...lines.map((l) => l.length)) * leading;
  const line = (lines: readonly string[][], from: number, count: number, bold: boolean): void => {
    lines.forEach((cell, i) => {
      const right = RIGHT_TYPES.has(columns[i]!.type);
      cell.slice(from, from + count).forEach((part, k) => text(part, right ? at[i]! + widths[i]! : at[i]!, size, { bold, right }, y + size + k * leading));
    });
    y += count * leading;
  };
  const head = table(heads, true);
  const named = heads.some((h) => h !== '');
  const openPage = (): void => {
    ops = [];
    pages.push(ops);
    y = TOP;
  };
  const drawHead = (): void => {
    if (named) {
      line(head, 0, Math.max(...head.map((h) => h.length)), true);
      y += 3;
    }
    rule(y, 0.6);
    y += 4;
  };
  const turn = (): void => {
    openPage();
    drawHead();
  };

  openPage();
  for (const part of wrap(printable(meta.reportName), WIDTH, 13.5, true)) {
    if (y + 18 > BOTTOM) openPage();
    text(part, MARGIN, 13.5, { bold: true }, y + 12);
    y += 18;
  }
  for (const part of [`${meta.workspaceName}, ${meta.ranAt}`, meta.filterSummary].filter((p) => p !== '').flatMap((p) => wrap(printable(p), WIDTH, 9))) {
    if (y + 12.5 > BOTTOM) openPage();
    text(part, MARGIN, 9, { gray: DIM }, y + 9);
    y += 12.5;
  }
  y += 10;
  // The names of the columns never stand alone at the foot.
  if (y + height(head) + 7 + leading > BOTTOM) openPage();
  drawHead();
  if (cells.length === 0) text(printable(input.emptyLabel), MARGIN, 9, { gray: DIM }, y + 9);

  for (const row of cells) {
    const lines = table(row, false);
    const count = Math.max(1, ...lines.map((l) => l.length));
    // A row stays whole; only one longer than a page goes on over the next.
    if (y + height(lines) > BOTTOM) turn();
    for (let from = 0; from < count; ) {
      const fits = Math.max(1, Math.floor((BOTTOM - y) / leading));
      const now = Math.min(fits, count - from);
      line(lines, from, now, false);
      from += now;
      if (from < count) turn();
    }
    y += 2;
  }

  const drawn: SheetPage[] = pages.map((own, i) => {
    ops = own;
    if (pages.length > 1) text(`Seite ${i + 1} von ${pages.length}`, MARGIN + WIDTH, 8, { gray: DIM, right: true }, PAGE_HEIGHT - 28);
    return { number: i + 1, width: PAGE_WIDTH, height: PAGE_HEIGHT, ops: own };
  });
  return Buffer.from(drawSheetPdf(drawn, { title: meta.reportName, language: 'de-CH', graphic: null, payload: null, comment: null }), 'latin1');
}
