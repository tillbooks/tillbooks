/**
 * The sizes of an item's units, by day, as the tab «Einheiten» counts with them. A size is a fraction of the main unit (`num/den`)
 * exactly as the engine keeps it: a comparison is made on the fraction, a rounded figure is only ever shown, with «≈» before it.
 */
export interface Size {
  readonly num: number;
  readonly den: number;
}
export interface SizeFrom extends Size {
  readonly validFrom: string;
  /** Why, as it was entered. */
  readonly reason?: string | null;
}
/** A further unit as `item_unit_list` answers it. */
export interface Unit extends Size {
  readonly unit: string;
  readonly gtin: string | null;
  /** The whole unit as one word: another one says that something of it moved. */
  readonly version: string;
  /** The size it began with, once a change has a day. */
  readonly first?: Size;
  /** By day, the oldest first. */
  readonly changes?: readonly SizeFrom[];
}

export const ONE: Size = { num: 1, den: 1 };
const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
export const reduced = (num: number, den: number): Size => ({ num: num / gcd(num, den), den: den / gcd(num, den) });
export const same = (a: Size, b: Size): boolean => a.num * b.den === b.num * a.den;
export const less = (a: Size, b: Size): boolean => a.num * b.den < b.num * a.den;

const began = (u: Unit): Size => u.first ?? u;
/** The change that holds on a day; null: the size it began with. */
export const changeOn = (u: Unit, day: string): SizeFrom | null => u.changes?.findLast((c) => c.validFrom <= day) ?? null;
export function sizeOn(u: Unit, day: string): Size {
  const { num, den } = changeOn(u, day) ?? began(u);
  return { num, den };
}
export const planned = (u: Unit, today: string): SizeFrom[] => (u.changes ?? []).filter((c) => c.validFrom > today);
/** What held before the size in force: the day it ended on, the newest last. */
export function past(u: Unit, today: string): (Size & { until: string })[] {
  const now = changeOn(u, today);
  if (now === null) return [];
  const until = [...(u.changes ?? [])].filter((c) => c.validFrom <= now.validFrom);
  return until.map((c, i) => ({ ...(i === 0 ? began(u) : (until[i - 1] as SizeFrom)), until: dayBefore(c.validFrom) })).map(({ num, den, until: last }) => ({ num, den, until: last }));
}
/** The smallest first, as the sizes are on that day. */
export const bySize = (units: readonly Unit[], day: string): Unit[] =>
  [...units].sort((a, b) => (less(sizeOn(a, day), sizeOn(b, day)) ? -1 : less(sizeOn(b, day), sizeOn(a, day)) ? 1 : a.unit.localeCompare(b.unit)));

const move = (day: string, by: number): string => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + by);
  return d.toISOString().slice(0, 10);
};
export const dayBefore = (day: string): string => move(day, -1);
export const dayAfter = (day: string): string => move(day, 1);
/** Every day after today on which a unit changes. */
export const daysAhead = (units: readonly Unit[], today: string): string[] => [...new Set(units.flatMap((u) => planned(u, today).map((c) => c.validFrom)))].sort();
/** The day a new size is offered for: the first of the month after the last planned one. */
export function nextFreeDay(units: readonly Unit[], today: string): string {
  const last = daysAhead(units, today).at(-1) ?? today;
  const [y, m] = [Number(last.slice(0, 4)), Number(last.slice(5, 7))];
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
}

// --- figures as words -----------------------------------------------------------------------------------------------------

const grouped = (whole: string): string => whole.replace(/\B(?=(\d{3})+(?!\d))/g, "'");
/** At most three decimals; `exact` is false when more were cut. */
export function decimal(n: number): { text: string; exact: boolean } {
  const milli = Math.round(n * 1000);
  const [whole = '0', rest] = String(milli / 1000).split('.');
  return { text: `${grouped(whole)}${rest === undefined ? '' : `.${rest}`}`, exact: Math.abs(n * 1000 - milli) < 1e-6 };
}
/** A size as it is typed: a decimal where it is one, else its fraction (a third is 1/3, never 0.333). */
export const sizeText = ({ num, den }: Size): string => ((num * 1000) % den === 0 ? decimal(num / den).text : `${num}/${den}`);

export type Slip = 'missing' | 'above_zero' | 'no_number' | 'unclear';
const MOST = 10_000_000;
export function readSize(typed: string): Size | { slip: Slip } {
  // A blank or an apostrophe parts thousands and nothing else: «2 1/2» is no 21/2.
  const plain = typed.trim();
  const text = (/^\d{1,3}(?:['’\s]\d{3})+(?:[.,]\d+)?$/.test(plain) ? plain.replace(/['’\s]/g, '') : plain).replace(',', '.');
  // «1.000» and «1,200» are a thousand to one person and one to the next.
  if (/^[1-9]\d{0,2}(?:,\d{3}|\.\d\d0)$/.test(plain)) return { slip: 'unclear' };
  if (text === '') return { slip: 'missing' };
  const parts = /^(\d{1,8})\/(\d{1,8})$/.exec(text);
  const whole = /^(\d{1,8})(?:\.(\d{1,3}))?$/.exec(text);
  const [num, den] = parts !== null ? [Number(parts[1]), Number(parts[2])] : whole !== null ? [Number(`${whole[1]}${(whole[2] ?? '').padEnd(3, '0')}`), 1000] : [NaN, NaN];
  if (Number.isNaN(num) || num / den >= MOST) return { slip: 'no_number' };
  return num === 0 || den === 0 ? { slip: 'above_zero' } : reduced(num, den);
}

/** So much of the main unit counted in `size`: whole ones, and what is left over in the main unit. */
export function countIn(amount: Size, size: Size): { whole: number; rest: Size | null } {
  const [top, bottom] = [amount.num * size.den, amount.den * size.num];
  const whole = Math.floor(top / bottom);
  const left = amount.num * size.den - whole * size.num * amount.den;
  return { whole, rest: left === 0 ? null : reduced(left, amount.den * size.den) };
}
/** The next smaller unit on that day; null for the smallest. */
export const smaller = (units: readonly Unit[], of: Size, day: string, but: string): Unit | null =>
  bySize(units, day)
    .filter((u) => u.unit !== but && less(sizeOn(u, day), of))
    .at(-1) ?? null;

/** What people call several of a unit, for the names a company gives in German; every other name stays as it is. */
const MANY: Readonly<Record<string, string>> = {
  Karton: 'Kartons', Palette: 'Paletten', Halbpalette: 'Halbpaletten', Innenverpackung: 'Innenverpackungen', Verpackung: 'Verpackungen', Packung: 'Packungen', Rolle: 'Rollen', Harass: 'Harasse', Schachtel: 'Schachteln',
  Kiste: 'Kisten', Sack: 'Säcke', Dose: 'Dosen', Flasche: 'Flaschen', Seecontainer: 'Seecontainer', Tafel: 'Tafeln', Platte: 'Platten', Stange: 'Stangen', Paket: 'Pakete', Set: 'Sets', Tube: 'Tuben', Kanister: 'Kanister', Fass: 'Fässer', Box: 'Boxen', Paar: 'Paare', Stunde: 'Stunden', Tag: 'Tage',
};
export const nameOf = (word: string, n: number): string => (n === 1 ? word : (MANY[word] ?? word));
export const many = (n: number, word: string): string => `${decimal(n).text} ${nameOf(word, n)}`;

// --- names ----------------------------------------------------------------------------------------------------------------

export type NameSlip = 'missing' | 'taken' | 'too_long' | 'not_a_name';
/** The engine's own rule for a name (`unitNameOf`), said while it is typed. */
const NAME = /^[\p{L}\p{N}][\p{L}\p{N}\p{M}._-]*(?: [\p{L}\p{N}\p{M}._-]+)*$/u;
/** A sign nobody sees: two names that look the same would be two units. */
const UNSEEN = /\p{Default_Ignorable_Code_Point}/u;
/** `taken`: every name the item has, the main unit by its word and by its code. */
export function readName(typed: string, taken: readonly string[]): { name: string } | { slip: NameSlip } {
  const name = typed.trim().replace(/\s+/g, ' ').normalize('NFC');
  if (name === '') return { slip: 'missing' };
  const low = name.toLocaleLowerCase('de-CH');
  if (taken.some((n) => n.normalize('NFC').toLocaleLowerCase('de-CH') === low)) return { slip: 'taken' };
  if ([...name].length > 20) return { slip: 'too_long' };
  return NAME.test(name) && !UNSEEN.test(name) ? { name } : { slip: 'not_a_name' };
}
/** A bar code: null clears it. */
export function readGtin(typed: string): { gtin: string | null } | { slip: 'gtin' } {
  const digits = typed.replace(/\s/g, '');
  return digits === '' ? { gtin: null } : /^\d{8,14}$/.test(digits) ? { gtin: digits } : { slip: 'gtin' };
}
