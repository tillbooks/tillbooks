/**
 * WHAT A COLUMN HOLDS, read from its cells: a number, a date, a document number, a currency and a state are never cut, a text may
 * be. `TableList/useListWidths.ts` asks it for a `list`.
 */
export type ColumnKind = 'empty' | 'amount' | 'number' | 'date' | 'code' | 'currency' | 'status' | 'category' | 'text' | 'control';

/** What is never cut. */
const WHOLE: ReadonlySet<ColumnKind> = new Set(['amount', 'number', 'date', 'code', 'currency', 'status', 'category', 'control', 'empty']);
export const isWhole = (kind: ColumnKind): boolean => WHOLE.has(kind);

/** What a column's cells say. `blank` counts a cell without a text and without a picture or a control. */
export interface ColumnFacts {
  key: string;
  texts: readonly string[];
  /** Cells without text, picture or control. */
  blank: number;
  cells: number;
  numeric: boolean;
  status: boolean;
  control: boolean;
  /** The widest single state of a cell that says several, in px. */
  part?: number;
}

const DATE = /^(\d{1,2}\.\d{1,2}\.(\d{2}|\d{4})?|\d{4}-\d{2}-\d{2})([ ,]+\d{1,2}[:.]\d{2})?$/;
const CURRENCY = /^[A-Z]{3}$/;
const IBAN = /^[A-Z]{2}\d{2}( ?[\dA-Z]{4}){2,}( ?[\dA-Z]{1,4})?$/;
const MONEY = /^([A-Z]{3}\s?)?[-+\u2212]?\s?[\d'\u2019.,\s]*\d[.,]\d{2}(\s?[A-Z]{3})?$/;
const FIGURE = /^[-+\u2212]?[\d'\u2019.,\s]*\d\s?(%|[a-zA-Z]{1,5}\.?)?$/;
/** A dash for «nothing here»: a hyphen, an en dash, U+2014, a minus. */
const DASHES = /^[-\u2013\u2014\u2212.]*$/;

export const isBlankText = (text: string): boolean => DASHES.test(text.trim());

const most = (texts: readonly string[], test: (text: string) => boolean): boolean => texts.filter(test).length >= texts.length * 0.6;
/** A document number: one word with a digit in it (RE-2026-0012, 4711, CHE-123.456.789). */
const isCode = (text: string): boolean => IBAN.test(text) || (/\d/.test(text) && !/\s/.test(text) && text.length <= 34 && !text.includes('@'));

export function kindOf(facts: ColumnFacts): ColumnKind {
  if (facts.control) return 'control';
  if (facts.cells > 0 && facts.blank === facts.cells) return 'empty';
  const texts = facts.texts.map((text) => text.trim()).filter((text) => !isBlankText(text));
  if (texts.length === 0) return facts.numeric ? 'number' : 'status';
  if (most(texts, (text) => DATE.test(text))) return 'date';
  if (facts.numeric) return most(texts, (text) => MONEY.test(text)) ? 'amount' : 'number';
  if (most(texts, (text) => CURRENCY.test(text))) return 'currency';
  if (facts.status) return 'status';
  if (most(texts, (text) => MONEY.test(text))) return 'amount';
  if (most(texts, (text) => FIGURE.test(text) && !isCode(text))) return 'number';
  // Numbers, but some rows say a sentence instead («Ersatzteile Nachtrag 2026-12-22»): that one wraps.
  if (most(texts, isCode)) return texts.every((text) => isCode(text) || text.length <= 24) ? 'code' : 'text';
  // A word of a short list («Rechnung», «Offerte») stands on one line; a name of several words wraps, however few there are.
  const words = new Set(texts);
  if (texts.length >= 6 && words.size <= Math.max(2, texts.length / 4) && texts.every((text) => text.length <= 24 && !/\s/.test(text))) return 'category';
  return 'text';
}

/** The width of a text in the page's own type; its number of characters where nothing can be drawn (jsdom). */
export function inkOf(weight = 400): (text: string) => number {
  const pen = typeof CanvasRenderingContext2D === 'undefined' ? null : document.createElement('canvas').getContext('2d');
  if (pen === null) return (text) => text.length;
  pen.font = `${weight} 14px ${getComputedStyle(document.body).fontFamily}`;
  return (text) => pen.measureText(text).width;
}

/** How many rows are read: enough to know a column, few enough for a long table. */
const READ_ROWS = 60;

const STATES = '.status-word, .badge, .chip';
/** A state may have a short word beside it; with more than this many letters it is a sentence, and that wraps. */
const BESIDE_STATE = 24;

/** Reads what the shown rows say, per column, in the order of `keys`. The row's own ticks and menus are no column. */
export function readFacts(table: HTMLTableElement, columns: readonly { key: string; numeric: boolean; control?: boolean; headless?: boolean }[]): ColumnFacts[] {
  const rows = Array.from(table.querySelectorAll<HTMLTableRowElement>(':scope > tbody > tr.data-table-row')).slice(0, READ_ROWS);
  const lead = Array.from(table.tHead?.rows[0]?.cells ?? []).findIndex((cell) => cell.dataset.colKey !== undefined);
  const rest = Array.from(table.querySelectorAll<HTMLTableRowElement>(':scope > tbody > tr.data-table-row')).slice(READ_ROWS);
  const HOLDS = 'svg, img, canvas, input, button, select, [role="img"]';
  return columns.map((column, i) => {
    const cells = rows.flatMap((row) => row.cells[Math.max(0, lead) + i] ?? []);
    // What is on screen: a cell may hold a second form for the phone. jsdom has no `innerText`.
    const texts = cells.map((cell) => (cell.innerText as string | undefined) ?? cell.textContent ?? '');
    const has = (cell: Element, what: string) => cell.querySelector(what) !== null;
    const saysMore = (cell: Element, at: number) => has(cell, STATES) && (texts[at] ?? '').length - Array.from(cell.querySelectorAll(STATES)).reduce((sum, state) => sum + (state.textContent ?? '').length, 0) > BESIDE_STATE;
    const blank = cells.filter((cell, at) => isBlankText(texts[at] ?? '') && !has(cell, HOLDS)).length;
    // Blank in every row means every row, not the first ones.
    const later = blank === cells.length && rest.some((row) => {
      const cell = row.cells[Math.max(0, lead) + i];
      return cell !== undefined && (!isBlankText(cell.textContent ?? '') || has(cell, HOLDS));
    });
    return {
      key: column.key,
      texts,
      blank: later ? blank - 1 : blank,
      cells: cells.length,
      numeric: column.numeric,
      // Of the cells that say something: a column of a few warnings is one of states too.
      status: blank < cells.length && !cells.some(saysMore) && cells.filter((cell) => has(cell, STATES)).length >= (cells.length - blank) * 0.6,
      part: Math.max(0, ...cells.map((cell) => Array.from(cell.querySelectorAll(STATES))).filter((parts) => parts.length > 1).flatMap((parts) => parts.map((part) => Math.ceil(part.getBoundingClientRect().width)))),
      control:
        column.control === true ||
        (column.headless === true && cells.some((cell, at) => isBlankText(texts[at] ?? '') || has(cell, 'button, svg'))) ||
        cells.some((cell) => has(cell, 'input:not([type="hidden"]), select, textarea, .select-trigger, .btn:not(.icon-button), [role="switch"]')),
    };
  });
}
