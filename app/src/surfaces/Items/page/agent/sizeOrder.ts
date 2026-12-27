/**
 * A new size of a unit, typed as an order («Karton ab 01.02.2027 10 Stück»): read by a fixed rule, no model. What is not understood to the
 * last word is no order. Nothing is written here; the panel shows what it would change, and the person takes it or leaves it.
 */
import { parseDateAs } from '../../../../i18n';
import type { DateFormat } from '../../../../i18n/formatPrefs';
import { nameOf, readSize, same, sizeOn, type Size, type Slip, type Unit } from '../einheiten/model';

export interface SizeOrder {
  unit: Unit;
  day: string;
  /** What holds on that day as the book stands. */
  from: Size;
  to: Size;
}
export type ReadOrder =
  | { at: 'order'; order: SizeOrder }
  /** The day, or the size, is not said yet. */
  | { at: 'what_size'; unit: Unit; day: string }
  | { at: 'what_day'; unit: Unit; size: Size }
  | { at: 'past' }
  | { at: 'no_day' }
  | { at: 'already'; unit: Unit; day: string; size: Size }
  | { at: 'slip'; slip: Slip };

export interface Known {
  units: readonly Unit[];
  /** The word the page shows for a unit, and for the main unit. */
  word: (unit: string) => string;
  stock: string;
  today: string;
  format: DateFormat;
}

/** The words that say no more than the order itself, in both languages. */
const PLAIN = new Set(
  'ab am an im vom neu neue neuer neues nur noch enthält enthalten künftig sind ist hat haben der die das ein eine einen einer je pro zu mit grösse bitte setze ändere auf from on the a an per new now only holds hold contains contain with is has have of to size set change please'.split(' '),
);
const LANGUAGES = ['de-CH', 'en'];
export const MONTHS = new Map(
  LANGUAGES.flatMap((lang) => Array.from({ length: 12 }, (_, i): [string, number] => [new Intl.DateTimeFormat(lang, { month: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(2026, i, 1))).toLowerCase(), i + 1])),
);
export const iso = (y: number, m: number, d: number): string | null => parseDateAs(`${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`, 'iso');
/** Without its year: the next time that day comes, today included. */
export const next = (m: number, d: number, today: string): string | null => {
  const y = Number(today.slice(0, 4));
  const day = iso(y, m, d);
  return day !== null && day >= today ? day : iso(y + 1, m, d);
};
const spelled = (word: string): string => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const whole = (word: string, before = ''): RegExp => new RegExp(`(?<![\\p{L}\\p{N}])${before}${spelled(word)}(?![\\p{L}\\p{N}])`, 'gu');

/** Stands where the unit was: a number right before it counts units and is no size. And where the main unit was: a number before it is one. */
const UNIT = '\u0001';
const MAIN = '\u0002';

const couldBe = (text: string, open: 'year' | 'day', today: string): boolean => {
  if (!/^\d{1,4}\.?$/.test(text)) return false;
  const [n, year] = [Number(text), Number(today.slice(0, 4))];
  return (n >= 2000 && n < 2100) || (text.length === 2 && n >= (year % 100) - 1 && n <= (year % 100) + 10) || (open === 'day' && n <= 31);
};

const ASKS = /\?|^\s*(wie|was|wann|ab wann|seit wann|welche|welcher|welchen|welches|wer|wieviel|gibt|ist|sind|hat|haben|enthält|how|what|when|which|who|is|are|has|does|do)(?![\p{L}])/iu;
/** The person asks something: no order (`./unitQuestion.ts` reads those). */
export const asks = (typed: string): boolean => ASKS.test(typed);

/** No sentence written down here is as long; a pasted page is not read, so no pattern ever runs over one. */
export const LONGEST = 300;

/** Null: this is no order for a size. */
export function readOrder(typed: string, { units, word, stock, today, format }: Known): ReadOrder | null {
  if (typed.length > LONGEST || asks(typed)) return null;
  let text = ` ${typed.normalize('NFC').toLocaleLowerCase('de-CH').replace(/[!«»":;→=]/g, ' ').replace(/,(?!\d)/g, ' ')} `;
  const names = units
    .flatMap((unit) => [...new Set([unit.unit, word(unit.unit), nameOf(word(unit.unit), 2)])].map((name) => ({ unit, name: name.normalize('NFC').toLocaleLowerCase('de-CH') })))
    // The longest first: a «Halbpalette klein» is not read as a «Halbpalette».
    .sort((a, b) => b.name.length - a.name.length);
  const named = new Set<Unit>();
  for (const { name } of names) {
    // Two units that differ in capitals alone are both named: which one is meant is not known.
    text = text.replace(whole(name, '(?:(?<![.,/-])1\\s+)?'), () => (names.filter((x) => x.name === name).forEach((x) => named.add(x.unit)), ` ${UNIT} `));
  }
  const [unit] = named;
  if (unit === undefined || named.size > 1) return null;
  for (const name of [stock, word(stock), nameOf(word(stock), 2)]) text = text.replace(whole(name.toLocaleLowerCase('de-CH')), ` ${MAIN} `);

  const days: (string | null)[] = [];
  const sizes: { text: string; sure: boolean }[] = [];
  /** The day was typed without its year, or as a month alone. */
  let open: 'year' | 'day' | null = null;
  const parts = text.split(/\s+/).filter(Boolean);
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] as string;
    if (part === UNIT || part === MAIN) continue;
    const dotted = /^(\d{1,2})\.(\d{1,2})\.?$/.exec(part);
    const month = /^\d{1,2}\.?$/.test(part) ? MONTHS.get(parts[i + 1] ?? '') : undefined;
    const alone = MONTHS.get(part);
    if (month !== undefined || alone !== undefined) {
      const d = month === undefined ? 1 : Number(part.replace('.', ''));
      i += month === undefined ? 0 : 1;
      const year = /^20\d\d$/.test(parts[i + 1] ?? '') ? Number(parts[(i += 1)]) : null;
      const m = (month ?? alone) as number;
      days.push(year === null ? next(m, d, today) : iso(year, m, d));
      open = month === undefined ? (year === null ? 'day' : null) : year === null ? 'year' : null;
    } else if (/^\d+[./-]\d+[./-]\d{2,4}$/.test(part) || /^\d{4}-\d+-\d+$/.test(part)) days.push(parseDateAs(part, format) ?? parseDateAs(part, 'iso') ?? parseDateAs(part, 'ch'));
    else if (dotted !== null && part.endsWith('.')) {
      const year = /^20\d\d$/.test(parts[i + 1] ?? '') ? Number(parts[(i += 1)]) : null;
      days.push(year === null ? next(Number(dotted[2]), Number(dotted[1]), today) : iso(year, Number(dotted[2]), Number(dotted[1])));
      if (year === null) open = 'year';
    }
    else if (part === 'heute' || part === 'today') days.push(today);
    else if (part === 'morgen' || part === 'tomorrow') days.push(new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10));
    else if (/^\d[\d'’.,/]*$/.test(part)) {
      if (parts[i + 1] === UNIT) return null;
      sizes.push({ text: part, sure: parts[i + 1] === MAIN });
    }
    else if (!PLAIN.has(part)) return null;
  }
  const [day] = days;
  const [amount] = sizes;
  if (days.length > 1 || sizes.length > 1 || (day === undefined && amount === undefined)) return null;
  // The calendar has no such day.
  if (day === null) return { at: 'no_day' };
  // A number that could as well be the year, or the day of the month, that was left out is no size.
  if (amount !== undefined && !amount.sure && open !== null && couldBe(amount.text, open, today)) return { at: 'slip', slip: 'unclear' };
  const size = amount === undefined ? undefined : readSize(amount.text);
  if (size !== undefined && 'slip' in size) return { at: 'slip', slip: size.slip };
  if (day !== undefined && day <= today) return { at: 'past' };
  if (day === undefined) return { at: 'what_day', unit, size: size as Size };
  if (size === undefined) return { at: 'what_size', unit, day };
  const from = sizeOn(unit, day);
  return same(from, size) ? { at: 'already', unit, day, size } : { at: 'order', order: { unit, day, from, to: size } };
}
