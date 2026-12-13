/**
 * D243 R01, the Kassenbuch's shapes and pure helpers, shared by layout A (the Kassenbuch tab) and layout C (the
 * statement). Nothing here adds money up: every figure is the engine's, these only pick, order and word them.
 */
import { csvCell } from '../../../lib/csv';
import { bookToday } from '../../../lib/bookDay';


export interface CashRegisterDto {
  id: string;
  name: string;
  currency: string;
  ledgerAccountNumber: string;
  ledgerAccountName?: string;
  floatMinor?: number;
  isDefault: boolean;
  archived: boolean;
}

export interface CashReasonDto {
  code: string;
  name: string;
  direction: 'in' | 'out';
  kind: string;
  counterAccountNumber?: string | null;
  archived: boolean;
}

export interface CashBookRowDto {
  entryId: string;
  date: string;
  belegNumber: string | null;
  text: string | null;
  inMinor: number;
  outMinor: number;
  balanceMinor: number;
  reasonCode?: string | null;
  reasonName: string | null;
  party: string | null;
  purpose: string | null;
  eigenbeleg: boolean;
  belegFileIds: string[];
  source: string;
  reversesEntryId: string | null;
}

export interface CashBookDto {
  register: { id: string; name: string; currency: string; ledgerAccountNumber?: string };
  from: string;
  to: string;
  openingMinor: number;
  closingMinor: number;
  columns: string[];
  rows: CashBookRowDto[];
  negativeDays: number;
}

export interface CashDayDto {
  businessDay: string;
  closed: boolean;
  zNumbers: number[];
}

export interface CashCountDto {
  id: string;
  businessDay: string;
  differenceMinor: number;
  confirmed: boolean;
}

export interface SavedViewDto {
  viewId: string;
  name: string;
  filters: Record<string, unknown>;
}

export type DirFilter = 'all' | 'in' | 'out';

/** The state of one business day, as the engine's day events and counts say it. */
export type DayState = 'open' | 'confirm' | 'closed';

export const todayIso = (): string => bookToday();

/** A month key `YYYY-MM`, or `year:YYYY` for the whole year. */
export type PeriodKey = string;

export function periodRange(key: PeriodKey): { from: string; to: string } {
  if (key.startsWith('year:')) {
    const y = key.slice(5);
    return { from: `${y}-01-01`, to: `${y}-12-31` };
  }
  const [y, m] = key.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${key}-01`, to: `${key}-${String(last).padStart(2, '0')}` };
}

/** The twelve months back from `today`, newest first, then the whole current year. */
export function periodOptions(today: string, locale: string): { value: PeriodKey; label: string }[] {
  const fmt = new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'de-CH', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  const out: { value: PeriodKey; label: string }[] = [];
  for (let i = 0; i < 12; i += 1) {
    const d = new Date(Date.UTC(y, m - 1 - i, 1));
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    out.push({ value: key, label: fmt.format(d) });
  }
  out.push({ value: `year:${y}`, label: String(y) });
  return out;
}

/** The day's state: closed by its last day event, waiting for a second person, or open. */
export function dayState(day: string, closed: ReadonlySet<string>, unconfirmed: ReadonlySet<string>): DayState {
  if (closed.has(day)) return 'closed';
  if (unconfirmed.has(day)) return 'confirm';
  return 'open';
}

/** Newest first: the engine answers the book oldest first with its running Saldo per row. */
export function newestFirst(rows: readonly CashBookRowDto[]): CashBookRowDto[] {
  return [...rows].reverse();
}

export interface DayGroup {
  day: string;
  /** The Saldo before the day's first entry: the previous day's last Saldo, or the book's opening. */
  openingMinor: number;
  /** The Saldo after the day's last entry. */
  closingMinor: number;
  /** The day's entries, newest first. */
  rows: CashBookRowDto[];
}

/** The book in days, newest day first. Each day's Anfang and Ende are Saldi the engine computed. */
export function byDay(book: Pick<CashBookDto, 'rows' | 'openingMinor'>): DayGroup[] {
  const groups: DayGroup[] = [];
  let before = book.openingMinor;
  for (const r of book.rows) {
    let g = groups[groups.length - 1];
    if (g === undefined || g.day !== r.date) {
      g = { day: r.date, openingMinor: before, closingMinor: r.balanceMinor, rows: [] };
      groups.push(g);
    }
    g.rows.unshift(r);
    g.closingMinor = r.balanceMinor;
    before = r.balanceMinor;
  }
  return groups.reverse();
}

/**
 * One CSV field through the Studio's one CSV cell writer (`lib/csv.ts`, CWE-1236): a text a spreadsheet would read as a
 * formula (a lead of = + - @ tab or CR) gets a leading apostrophe and is quoted. A plain amount in francs ("-18.40") is
 * never a formula and stays a number.
 */
function csvField(v: string): string {
  return /^-?\d+(\.\d+)?$/.test(v) ? v : csvCell(v);
}

/** The book as a semicolon CSV (the Swiss Excel default), amounts in francs with two decimals, oldest first. */
export function bookCsv(book: CashBookDto, head: readonly string[]): string {
  const amount = (minor: number) => (minor / 100).toFixed(2);
  const lines = [head.map(csvField).join(';')];
  for (const r of book.rows) {
    lines.push(
      [r.date, r.belegNumber ?? '', r.text ?? '', r.reasonName ?? '', r.party ?? '', r.inMinor > 0 ? amount(r.inMinor) : '', r.outMinor > 0 ? amount(r.outMinor) : '', amount(r.balanceMinor)]
        .map(csvField)
        .join(';'),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}

/** Hand a text file to the browser. */
export function downloadText(name: string, mime: string, body: string): void {
  const url = URL.createObjectURL(new Blob([body], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}
