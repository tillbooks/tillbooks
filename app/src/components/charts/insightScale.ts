/**
 * The Insights chart's words and numbers for its axes (D303): pure functions, no DOM.
 *
 * ONE FORM FOR THE SCALE, everywhere: the whole amount in Swiss grouping (`50'000`), and from a million on
 * `1.5 Mio.`; one form per chart, never both on one axis. The scale is the reader's rough measure: the exact value
 * stands in the hover card, on focus, in the table and in the data behind the chart.
 */

export type InsightLocale = 'en' | 'de-CH';

const MONTHS: Readonly<Record<InsightLocale, readonly string[]>> = {
  'de-CH': ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez'],
  en: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
};

/** An axis label's type is 12px: a character takes about this much, digits included. */
const CHAR = 6.7;

/** About how wide a label is, in pixels (axis type). */
export function textWidth(text: string): number {
  return text.length * CHAR;
}

/** Round values from at or below `lo` to at or above `hi`, about `n` steps apart, in 1, 2 or 5 of a power of ten. */
export function ticks(lo: number, hi: number, n: number): number[] {
  const span = hi - lo || 1;
  const raw = span / Math.max(1, n);
  const power = 10 ** Math.floor(Math.log10(raw));
  const e = raw / power;
  const step = Math.max(1, (e > 5 ? 10 : e > 2 ? 5 : e > 1 ? 2 : 1) * power);
  const first = Math.floor(lo / step);
  const last = Math.max(first + 1, Math.ceil(hi / step));
  return Array.from({ length: last - first + 1 }, (_, i) => (first + i) * step);
}

/** A number of millions: Swiss grouping before the point, no empty decimals after it. */
function millions(v: number, digits: number): string {
  const [whole = '0', rest] = String(Number((Math.abs(v) / 100_000_000).toFixed(digits))).split('.');
  return `${v < 0 ? '-' : ''}${grouped(Number(whole))}${rest === undefined ? '' : `.${rest}`}`;
}

function grouped(whole: number): string {
  return String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, "'");
}

/**
 * The scale's form for a chart whose largest value is `max` (Rappen, or basis points): the function that writes a
 * value on the axis and on a bar's end. `digits` is how many decimals a million takes: one on the scale, two on a bar.
 * An amount the short form would round to nothing is written out: a value that is there never reads as zero.
 */
export function scaleText(unit: 'money' | 'bp' | 'count', max: number, locale: InsightLocale, digits = 1): (v: number) => string {
  if (unit === 'count') return (v) => `${v < 0 ? '-' : ''}${grouped(Math.round(Math.abs(v)))}`;
  if (unit === 'bp') return (v) => `${Number((v / 100).toFixed(Math.abs(max) < 100 || (v !== 0 && Math.abs(v) < 5) ? 2 : 1))} %`;
  const million = locale === 'en' ? ' m' : ' Mio.';
  const rappen = (v: number) => (v / 100).toFixed(2);
  const francs = (v: number) => (v !== 0 && Math.abs(v) < 50 ? rappen(v) : `${v < 0 ? '-' : ''}${grouped(Math.round(Math.abs(v) / 100))}`);
  if (Math.abs(max) >= 100_000_000)
    return (v) => {
      if (v === 0) return '0';
      const short = millions(v, digits);
      return Number(short.replace(/'/g, '')) === 0 ? francs(v) : `${short}${million}`;
    };
  // A step below one franc (a book of a few Rappen) keeps its Rappen.
  if (Math.abs(max) < 500) return (v) => (v === 0 ? '0' : rappen(v));
  return francs;
}

const MONTH = /^(\d{4})-(\d{2})$/;
const QUARTER = /^(\d{4})-Q(\d)$/;
const YEAR = /^\d{4}$/;
const DAY = /^\d{4}-(\d{2})-(\d{2})$/;

/** The categories follow the calendar: months, quarters, years or weeks. */
export function isTime(keys: readonly string[]): boolean {
  return keys.length > 0 && keys.every((k) => MONTH.test(k) || QUARTER.test(k) || YEAR.test(k) || DAY.test(k));
}

/** A period's key as its axis label: `Jan`, `Q1`, `2026`, `21.12.`; any other category by its own words. */
export function axisLabel(key: string, words: string, locale: InsightLocale): string {
  const month = MONTH.exec(key);
  if (month !== null) return MONTHS[locale][Number(month[2]) - 1] ?? words;
  const quarter = QUARTER.exec(key);
  if (quarter !== null) return `Q${quarter[2]}`;
  const day = DAY.exec(key);
  if (day !== null) return `${day[2]}.${day[1]}.`;
  return words;
}

/** The year a month or a quarter belongs to, or null where the label says it already. */
export function yearOf(key: string): string | null {
  return (MONTH.exec(key) ?? QUARTER.exec(key))?.[1] ?? null;
}

/** A category in full, for the hover card and the table: `Januar 2026`, `Q1 2026`, `21.12.2026`. */
export function fullLabel(key: string, words: string): string {
  const quarter = QUARTER.exec(key);
  if (quarter !== null) return `Q${quarter[2]} ${quarter[1]}`;
  const day = DAY.exec(key);
  if (day !== null) return `${day[2]}.${day[1]}.${key.slice(0, 4)}`;
  return words;
}

/** Whether a period that is still running is cut at `to`, or its figure already takes in all of it (a VAT quarter). */
export function isCut(key: string, to: string): boolean {
  const last = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  const year = Number(key.slice(0, 4));
  const quarter = QUARTER.exec(key);
  const end = MONTH.test(key) ? last(year, Number(key.slice(5, 7))) : quarter !== null ? last(year, Number(quarter[2]) * 3) : YEAR.test(key) ? `${key}-12-31` : new Date(Date.parse(`${key}T00:00:00.000Z`) + 6 * 86_400_000).toISOString().slice(0, 10);
  return to < end;
}

/** A month's key in words (`Oktober 2026`): the trend of a key figure carries keys only. */
export function monthName(key: string, locale: InsightLocale): string {
  if (!MONTH.test(key)) return key;
  return new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'de-CH', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${key}-01T00:00:00.000Z`));
}

/** A date's month as the axis writes it (`Okt`). */
export function monthShort(key: string, locale: InsightLocale): string {
  return axisLabel(key.slice(0, 7), key, locale);
}

/**
 * Which categories carry a label when not all of them fit: every one, or every 2nd, 3rd, 6th or 12th. Months keep
 * the calendar's own steps (January, April, July, October), wherever the window starts. A period still running
 * (`running`, its index) always carries its label, because its star is what the note under the chart explains.
 */
export function labelled(keys: readonly string[], widest: number, band: number, running = -1): boolean[] {
  const need = Math.max(1, Math.ceil((widest + 8) / Math.max(1, band)));
  const every = [1, 2, 3, 4, 6, 12].find((x) => x >= need) ?? need;
  const month = MONTH.test(keys[0] ?? '');
  const place = (i: number) => (month ? Number((keys[i] ?? '').slice(5, 7)) - 1 : i);
  const first = running < 0 ? 0 : place(running) % every;
  return keys.map((_, i) => place(i) % every === first);
}

/** Words on at most two lines that each fit `width`; null when they do not. */
export function twoLines(words: string, width: number): string[] | null {
  if (textWidth(words) <= width) return [words];
  const parts = words.split(' ');
  for (let i = 1; i < parts.length; i += 1) {
    const a = parts.slice(0, i).join(' ');
    const b = parts.slice(i).join(' ');
    if (textWidth(a) <= width && textWidth(b) <= width) return [a, b];
  }
  return null;
}

/** An account's name without its number (`4000 Materialaufwand`): the number stands in the full name on hover. */
export function shortName(words: string): string {
  return words.replace(/^\d{3,5} (?=\S)/, '');
}
