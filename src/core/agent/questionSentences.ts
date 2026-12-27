/**
 * A26 US-A26.6: the questions about turnover and open debtors that `ledger_qa` knows, whole.
 *
 * THE RULE: the whole question, from its first to its last word, is one of the sentences of this file, or it is not
 * answered. Nothing is taken out, skipped or searched for inside a longer text, so a word has a meaning only at its
 * place in a sentence. A wording that people use is added here as a row, with its days in the test; never as a word.
 *
 * A sentence has two holes: `FIGURE`, out of one of two closed lists, and `PERIOD`, a phrase of the tables below. In a
 * phrase the capitals stand for a number: `JJJJ` a year, `GJ` a pair of years (2025/26), `MONAT` a month (12.2025 or
 * 2025-12), `TAG` a day (31.12.2025 or 2025-12-31).
 *
 * Years, halves and quarters are the business year's, which is named by the year it starts in; a month is the
 * calendar's. A quarter, half or month without a year is the last one that has begun. Open debtors stand on a day.
 */

import { normalizeText } from '../text/normalize.js';
import { addDays, shiftMonths, type Window } from '../insights/period.js';
import { firstDayOf } from '../ledger/periods.js';
import { fixedPattern } from '../text/pattern.js';

export type QuestionFigure = 'revenue' | 'open_items';

export type QuestionRead =
  | { figure: 'revenue'; /** None: all years. */ window?: Window; /** «Geschäftsjahr 2025/26», in a book whose year is not the calendar's. */ year?: string }
  | { figure: 'open_items'; /** None: today. */ asOf?: string };

// --- The figures ---------------------------------------------------------------------------------

/** The turnover words, each with the only length of period it takes. */
const TURNOVER: Readonly<Record<string, Kind | null>> = {
  umsatz: null, gesamtumsatz: null, turnover: null, revenue: null, 'total turnover': null, 'total revenue': null,
  jahresumsatz: 'year', quartalsumsatz: 'quarter', monatsumsatz: 'month',
};
/** The open-debtors words; `count` where «how many» asks for them and not for customers. */
const DEBTORS: Readonly<Record<string, { count: boolean }>> = {
  'offene posten': { count: true }, 'offene rechnungen': { count: true }, 'offene debitoren': { count: true },
  'offenen posten': { count: true }, 'offenen rechnungen': { count: true }, 'offenen debitoren': { count: true },
  debitoren: { count: false }, 'open items': { count: true }, 'open invoices': { count: true }, 'outstanding invoices': { count: true }, receivables: { count: false },
};

// --- The sentences -------------------------------------------------------------------------------

interface Sentence {
  /** `[a|b]` is a choice that may be left out, `(a|b)` one that may not; `PERIOD` may be left out, with its blank. */
  text: string;
  /** The figure it can ask for; both when left out. */
  only?: QuestionFigure;
  /** It can ask how many there are: bare «Debitoren» could be customers. */
  counts?: true;
  /** It asks about the past: open debtors then need a day before today. */
  past?: true;
  /** The period stands before the figure and must be there, in its bare form. */
  before?: true;
  /** The period the sentence itself says. */
  says?: string;
}

const DE = '[der|die|unser|unsere|mein|meine]';
const DE_ACC = '[den|die|unseren|unsere|meinen|meine]';
const EN = '[the|our|my]';
/** «Was ist Umsatz» asks what the word means, so that sentence needs its article. */
const must = (article: string): string => article.replace('[', '(').replace(']', ')');

export const SENTENCES: readonly Sentence[] = [
  { text: 'FIGURE PERIOD' },
  { text: 'PERIOD FIGURE', only: 'revenue', before: true },
  { text: "last year's FIGURE", only: 'revenue', says: 'last year' },
  { text: `wie hoch (ist|sind) ${DE} FIGURE PERIOD` },
  { text: `wie hoch (war|waren) ${DE} FIGURE PERIOD`, past: true },
  { text: `was (ist|sind) ${must(DE)} FIGURE PERIOD` },
  { text: `was (war|waren) ${DE} FIGURE PERIOD`, past: true },
  { text: `(zeig|zeige) mir ${DE_ACC} FIGURE PERIOD` },
  { text: '(wie viel|wieviel) FIGURE haben wir PERIOD', counts: true },
  { text: '(wie viel|wieviel) FIGURE hatten wir PERIOD', past: true, counts: true },
  { text: '(wie viel|wieviel) FIGURE (haben|hatten) wir PERIOD gemacht', only: 'revenue' },
  { text: 'wie viele FIGURE haben wir PERIOD', only: 'open_items', counts: true },
  { text: `(what is|what are|what's) ${must(EN)} FIGURE PERIOD` },
  { text: `what (was|were) ${EN} FIGURE PERIOD`, past: true },
  { text: "(what is|what's|what was) last year's FIGURE", only: 'revenue', says: 'last year' },
  { text: `how high is ${EN} FIGURE PERIOD` },
  { text: `how high was ${EN} FIGURE PERIOD`, past: true },
  { text: `show me ${EN} FIGURE PERIOD` },
  { text: "show me last year's FIGURE", only: 'revenue', says: 'last year' },
  { text: 'how much FIGURE did we make PERIOD', only: 'revenue' },
  { text: 'how much FIGURE do we have PERIOD' },
  { text: 'how much FIGURE did we have PERIOD', past: true },
  { text: 'how many FIGURE do we have PERIOD', only: 'open_items', counts: true },
];

// --- The periods ---------------------------------------------------------------------------------

type Kind = 'year' | 'half' | 'quarter' | 'month' | 'day' | 'span' | 'all';

/** What a phrase is read with: the book's today, its business year's first day (`MM-DD`), and the numbers in it. */
interface Read {
  today: string;
  fiscalStart: string;
  numbers: string[];
}
interface Phrase {
  kind: Kind;
  /** Undefined: it says nothing in this book (a pair of years in a calendar book, quarters that start mid-month). */
  days: (r: Read) => Window | undefined;
  /** Its name may stand before the figure: «2025 Umsatz». */
  bare?: true;
  /** A business year, to be named in the answer. */
  names?: true;
}

const calendar = (r: Read): boolean => r.fiscalStart === '01-01';
/** The first day of the business year that starts in `year`, as the books have it. */
const startOf = (r: Read, year: number): string => firstDayOf(year, r.fiscalStart);
/** The year the business year of today starts in. */
function thisYear(r: Read): number {
  const year = Number(r.today.slice(0, 4));
  return r.today >= startOf(r, year) ? year : year - 1;
}
const yearOf = (r: Read, year: number): Window => ({ from: startOf(r, year), to: addDays(startOf(r, year + 1), -1) });
/** The `n`th part of `months` months of the business year that starts in `year`; none where the parts begin mid-month. */
function partOf(r: Read, year: number, months: 3 | 6, n: number): Window | undefined {
  if (!r.fiscalStart.endsWith('-01')) return undefined;
  const from = shiftMonths(startOf(r, year), months * (n - 1));
  return { from, to: addDays(shiftMonths(from, months), -1) };
}
const monthOf = (first: string): Window => ({ from: first, to: addDays(shiftMonths(first, 1), -1) });
const iso = (year: number, month: number): string => `${year}-${String(month).padStart(2, '0')}-01`;
/** «2025/26» and «2025/2026»: the second is the first plus one, and the book's year is not the calendar's. */
function pairOf(r: Read, pair: string | undefined): number | undefined {
  const [a = '', b = ''] = (pair ?? '').split('/');
  const year = Number(a);
  return !calendar(r) && Number(b) === (b.length === 2 ? (year + 1) % 100 : year + 1) ? year : undefined;
}

/** The years a phrase can end in, by language: which year it is, or undefined. */
type YearTail = { text: string; year: (r: Read) => number | undefined; relative?: true };
const number = (r: Read): number => Number(r.numbers[0]);
const pair = (r: Read): number | undefined => pairOf(r, r.numbers[0]);
const back = (n: number) => (r: Read): number => thisYear(r) - n;
const TAILS_DE: readonly YearTail[] = [
  { text: 'JJJJ', year: number },
  { text: 'im jahr JJJJ', year: number, relative: true },
  { text: 'des jahres JJJJ', year: number, relative: true },
  { text: 'des geschäftsjahres JJJJ', year: number, relative: true },
  { text: 'GJ', year: pair, relative: true },
  { text: 'des geschäftsjahres GJ', year: pair, relative: true },
  { text: 'dieses jahr', year: back(0), relative: true },
  { text: 'dieses jahres', year: back(0), relative: true },
  { text: 'letztes jahr', year: back(1), relative: true },
  { text: 'im letzten jahr', year: back(1), relative: true },
  { text: 'des letzten jahres', year: back(1), relative: true },
  { text: 'im vorjahr', year: back(1), relative: true },
  { text: 'des vorjahres', year: back(1), relative: true },
];
const TAILS_EN: readonly YearTail[] = [
  { text: 'JJJJ', year: number },
  { text: 'of JJJJ', year: number },
  { text: 'GJ', year: pair, relative: true },
  { text: 'of GJ', year: pair, relative: true },
  { text: 'this year', year: back(0), relative: true },
  { text: 'of this year', year: back(0), relative: true },
  { text: 'last year', year: back(1), relative: true },
  { text: 'of last year', year: back(1), relative: true },
];

const MONTHS: readonly { de: readonly string[]; en: readonly string[] }[] = [
  { de: ['januar', 'jänner', 'jan', 'jan.'], en: ['january', 'jan', 'jan.'] },
  { de: ['februar', 'feb', 'feb.'], en: ['february', 'feb', 'feb.'] },
  { de: ['märz', 'maerz', 'mrz', 'mrz.', 'mär', 'mär.'], en: ['march', 'mar', 'mar.'] },
  { de: ['april', 'apr', 'apr.'], en: ['april', 'apr', 'apr.'] },
  { de: ['mai'], en: ['may'] },
  { de: ['juni', 'jun', 'jun.'], en: ['june', 'jun', 'jun.'] },
  { de: ['juli', 'jul', 'jul.'], en: ['july', 'jul', 'jul.'] },
  { de: ['august', 'aug', 'aug.'], en: ['august', 'aug', 'aug.'] },
  { de: ['september', 'sept', 'sept.', 'sep', 'sep.'], en: ['september', 'sept', 'sept.', 'sep', 'sep.'] },
  { de: ['oktober', 'okt', 'okt.'], en: ['october', 'oct', 'oct.'] },
  { de: ['november', 'nov', 'nov.'], en: ['november', 'nov', 'nov.'] },
  { de: ['dezember', 'dez', 'dez.'], en: ['december', 'dec', 'dec.'] },
];
const DE_NTH = [['erstes', 'ersten'], ['zweites', 'zweiten'], ['drittes', 'dritten'], ['viertes', 'vierten']] as const;
const EN_NTH = ['first', 'second', 'third', 'fourth'] as const;

/** Every phrase of a period, once: `phrase -> its days`. Two rows that make one phrase are a mistake and stop here. */
export const PERIODS: ReadonlyMap<string, Phrase> = (() => {
  const rows = new Map<string, Phrase>();
  const add = (texts: string | readonly string[], phrase: Phrase): void => {
    for (const text of typeof texts === 'string' ? [texts] : texts) {
      if (rows.has(text)) throw new Error(`two rows for the period «${text}»`);
      rows.set(text, phrase);
    }
  };

  // Years.
  const year = (of: (r: Read) => number | undefined, bare = false): Phrase => ({
    kind: 'year',
    names: true,
    ...(bare ? { bare: true as const } : {}),
    days: (r) => {
      const y = of(r);
      return y === undefined ? undefined : yearOf(r, y);
    },
  });
  add('JJJJ', year(number, true));
  add(['jahr JJJJ', 'im jahr JJJJ', 'im ganzen jahr JJJJ', 'des jahres JJJJ', 'für das jahr JJJJ', 'für JJJJ', 'in JJJJ', 'for JJJJ', 'in the year JJJJ', 'for the year JJJJ'], year(number));
  add('GJ', year(pair, true));
  for (const [slot, of] of [['JJJJ', number], ['GJ', pair]] as const) {
    add(['geschäftsjahr', 'im geschäftsjahr', 'des geschäftsjahres', 'für das geschäftsjahr', 'gj', 'im gj', 'fiscal year', 'in fiscal year', 'for fiscal year', 'financial year', 'in financial year', 'for financial year'].map((t) => `${t} ${slot}`), year(of));
  }
  add(['kalenderjahr JJJJ', 'im kalenderjahr JJJJ', 'calendar year JJJJ', 'in calendar year JJJJ', 'for calendar year JJJJ'], { kind: 'year', days: (r) => ({ from: `${r.numbers[0]}-01-01`, to: `${r.numbers[0]}-12-31` }) });
  add(['dieses jahr', 'in diesem jahr', 'im laufenden jahr', 'dieses geschäftsjahr', 'in diesem geschäftsjahr', 'im laufenden geschäftsjahr', 'this year', 'this fiscal year', 'this financial year'], year(back(0)));
  add(['letztes jahr', 'im letzten jahr', 'im ganzen letzten jahr', 'des letzten jahres', 'vorjahr', 'im vorjahr', 'letztes geschäftsjahr', 'im letzten geschäftsjahr', 'last year', 'last fiscal year', 'last financial year'], year(back(1)));
  add(['vorletztes jahr', 'im vorletzten jahr', 'vorletztes geschäftsjahr', 'im vorletzten geschäftsjahr', 'the year before last', 'in the year before last'], year(back(2)));

  // Halves and quarters, alone (the last one that has begun) and with their year.
  const parts = (months: 3 | 6, n: number, names: { bare: readonly string[]; de: readonly string[]; en: readonly string[] }): void => {
    const kind = months === 3 ? 'quarter' : 'half';
    const alone = (bare: boolean): Phrase => ({
      kind,
      ...(bare ? { bare: true as const } : {}),
      days: (r) => {
        const now = partOf(r, thisYear(r), months, n);
        return now !== undefined && now.from > r.today ? partOf(r, thisYear(r) - 1, months, n) : now;
      },
    });
    const of = (tail: YearTail, bare: boolean): Phrase => ({
      kind,
      ...(bare ? { bare: true as const } : {}),
      days: (r) => {
        const y = tail.year(r);
        return y === undefined ? undefined : partOf(r, y, months, n);
      },
    });
    const both = [...new Map([...TAILS_DE, ...TAILS_EN].map((t) => [t.text, t])).values()];
    const bareTail = (t: YearTail): boolean => t.text === 'JJJJ' || t.text === 'GJ';
    for (const [list, tails] of [[names.bare, both], [names.de, TAILS_DE], [names.en, TAILS_EN]] as const) {
      for (const name of list) {
        add(name, alone(list === names.bare));
        for (const tail of tails) add(`${name} ${tail.text}`, of(tail, list === names.bare && bareTail(tail)));
      }
    }
    for (const name of names.bare) add(`${name}/JJJJ`, of({ text: 'JJJJ', year: number }, true));
  };
  for (let n = 1; n <= 4; n += 1) {
    const [nth, nthDat] = DE_NTH[n - 1] as readonly [string, string];
    parts(3, n, {
      bare: [`q${n}`],
      de: [`im q${n}`, `${n}. quartal`, `im ${n}. quartal`, `${nth} quartal`, `im ${nthDat} quartal`],
      en: [`in q${n}`, `${EN_NTH[n - 1]} quarter`, `in the ${EN_NTH[n - 1]} quarter`],
    });
  }
  for (let n = 1; n <= 2; n += 1) {
    const [nth, nthDat] = DE_NTH[n - 1] as readonly [string, string];
    parts(6, n, {
      bare: [`h${n}`],
      de: [`im h${n}`, ...['halbjahr', 'semester'].flatMap((w) => [`${n}. ${w}`, `im ${n}. ${w}`, `${nth} ${w}`, `im ${nthDat} ${w}`])],
      en: [`in h${n}`, `${EN_NTH[n - 1]} half`, `in the ${EN_NTH[n - 1]} half`],
    });
  }
  const quarter = (n: 0 | 1): Phrase => ({
    kind: 'quarter',
    days: (r) => {
      const all = [1, 2, 3, 4].flatMap((q) => partOf(r, thisYear(r), 3, q) ?? []);
      const now = all.filter((q) => q.from <= r.today).at(-1);
      return now === undefined || n === 0 ? now : { from: shiftMonths(now.from, -3), to: addDays(now.from, -1) };
    },
  });
  add(['dieses quartal', 'in diesem quartal', 'this quarter'], quarter(0));
  add(['letztes quartal', 'im letzten quartal', 'last quarter'], quarter(1));

  // Months: the calendar's. Beside a word for a year only where the business year is the calendar's.
  MONTHS.forEach((names, m) => {
    const alone: Phrase = {
      kind: 'month',
      days: (r) => {
        const y = Number(r.today.slice(0, 4));
        return monthOf(iso(y, m + 1) <= r.today ? iso(y, m + 1) : iso(y - 1, m + 1));
      },
    };
    const of = (tail: YearTail): Phrase => ({
      kind: 'month',
      days: (r) => {
        const y = tail.year(r);
        return y === undefined || (tail.relative === true && !calendar(r)) ? undefined : monthOf(iso(y, m + 1));
      },
    });
    const twice = new Set(names.en.filter((n) => names.de.includes(n)));
    const either = [...new Map([...TAILS_DE, ...TAILS_EN].map((t) => [t.text, t])).values()];
    const row = (name: string, tails: readonly YearTail[], bare: boolean): void => {
      add(name, { ...alone, ...(bare ? { bare: true as const } : {}) });
      for (const tail of tails) add(`${name} ${tail.text}`, { ...of(tail), ...(bare && tail.text === 'JJJJ' ? { bare: true as const } : {}) });
    };
    for (const name of names.de) row(name, twice.has(name) ? either : TAILS_DE, true);
    for (const name of names.en) if (!twice.has(name)) row(name, TAILS_EN, true);
    for (const name of names.de) row(`im ${name}`, TAILS_DE, false);
    for (const name of names.de) row(`im monat ${name}`, TAILS_DE, false);
    for (const name of names.en) row(`in ${name}`, TAILS_EN, false);
    for (const name of names.en) row(`for ${name}`, TAILS_EN, false);
  });
  add('MONAT', { kind: 'month', bare: true, days: (r) => monthOf(`${r.numbers[0]}-01`) });
  add(['im MONAT', 'in MONAT', 'for MONAT'], { kind: 'month', days: (r) => monthOf(`${r.numbers[0]}-01`) });
  const month = (n: 0 | 1): Phrase => ({ kind: 'month', days: (r) => monthOf(shiftMonths(`${r.today.slice(0, 7)}-01`, -n)) });
  add(['diesen monat', 'in diesem monat', 'this month'], month(0));
  add(['letzten monat', 'im letzten monat', 'im vormonat', 'last month'], month(1));

  // Days, a span of two days, and all there is.
  const day = (of: (r: Read) => string): Phrase => ({ kind: 'day', days: (r) => ({ from: of(r), to: of(r) }) });
  add(['heute', 'today'], day((r) => r.today));
  add(['gestern', 'yesterday'], day((r) => addDays(r.today, -1)));
  add(['am TAG', 'on TAG'], day((r) => r.numbers[0] as string));
  add(['vom TAG bis TAG', 'von TAG bis TAG', 'from TAG to TAG'], {
    kind: 'span',
    days: (r) => ((r.numbers[0] as string) <= (r.numbers[1] as string) ? { from: r.numbers[0] as string, to: r.numbers[1] as string } : undefined),
  });
  add(['insgesamt', 'aller jahre', 'über alle jahre', 'in total', 'of all years'], { kind: 'all', days: () => undefined });
  return rows;
})();

/**
 * The days open debtors can stand on: `phrase -> the day`. «Ende» and «at the end of» take a period of the table above
 * that has a name of its own, and mean its last day. A period alone is refused: «offene Debitoren 2025» can mean the
 * invoices of 2025 or the day 31.12.2025.
 */
export const DAYS: ReadonlyMap<string, (r: Read) => string | undefined> = (() => {
  const rows = new Map<string, (r: Read) => string | undefined>();
  const add = (texts: readonly string[], day: (r: Read) => string | undefined): void => {
    for (const text of texts) {
      if (rows.has(text)) throw new Error(`two rows for the day «${text}»`);
      rows.set(text, day);
    }
  };
  add(['heute', 'per heute', 'today', 'as of today', 'insgesamt', 'in total'], (r) => r.today);
  add(['gestern', 'per gestern', 'yesterday', 'as of yesterday'], (r) => addDays(r.today, -1));
  add(['per TAG', 'am TAG', 'as of TAG', 'on TAG'], (r) => r.numbers[0]);
  // «Ende 2025» and «Ende letztes Jahr» are 31 December or the end of the business year: told only where they are one day.
  const EITHER = ['JJJJ', 'letztes jahr', 'last year'];
  const end = (phrase: string, text = phrase) => (r: Read): string | undefined =>
    EITHER.includes(phrase) && !/geschäftsjahr|fiscal/.test(text) && !calendar(r) ? undefined : PERIODS.get(phrase)?.days(r)?.to;
  const de = ['ende', 'per ende'];
  for (const [text, phrase] of [
    ['JJJJ', 'JJJJ'], ['GJ', 'GJ'], ['geschäftsjahr JJJJ', 'geschäftsjahr JJJJ'], ['geschäftsjahr GJ', 'geschäftsjahr GJ'], ['MONAT', 'MONAT'],
    ['letztes jahr', 'letztes jahr'], ['letzten jahres', 'letztes jahr'], ['des letzten jahres', 'letztes jahr'], ['vorjahr', 'letztes jahr'], ['letztes geschäftsjahr', 'letztes jahr'],
    ['letztes quartal', 'letztes quartal'], ['letzten quartals', 'letztes quartal'], ['letzten monat', 'letzten monat'], ['letzten monats', 'letzten monat'], ['vormonat', 'letzten monat'],
  ] as const) add(de.map((d) => `${d} ${text}`), end(phrase, text));
  for (const [text, phrase] of [['JJJJ', 'JJJJ'], ['GJ', 'GJ'], ['fiscal year JJJJ', 'JJJJ'], ['fiscal year GJ', 'GJ'], ['MONAT', 'MONAT'], ['last year', 'last year'], ['last quarter', 'last quarter'], ['last month', 'last month']] as const) {
    add([`at the end of ${text}`], end(phrase, text));
  }
  for (let n = 1; n <= 4; n += 1) for (const tail of ['', ' JJJJ', ' GJ']) {
    add(de.flatMap((d) => [`${d} q${n}${tail}`, `${d} ${n}. quartal${tail}`]), end(`q${n}${tail}`));
    add([`at the end of q${n}${tail}`], end(`q${n}${tail}`));
  }
  for (const names of MONTHS) for (const tail of ['', ' JJJJ']) {
    for (const name of names.de) add(de.map((d) => `${d} ${name}${tail}`), end(`${name}${tail}`));
    for (const name of names.en) add([`at the end of ${name}${tail}`], end(`${name}${tail}`));
  }
  return rows;
})();

// --- Reading -------------------------------------------------------------------------------------

const realDay = (d: string): boolean => {
  const at = Date.parse(`${d}T00:00:00.000Z`);
  return !Number.isNaN(at) && new Date(at).toISOString().slice(0, 10) === d;
};
const pad = (n: string): string => n.padStart(2, '0');

/** The phrase with its numbers taken out, or undefined where one is no real day, month or year (1900 to 2099). */
export function slotsOf(phrase: string): { phrase: string; numbers: string[] } | undefined {
  const numbers: string[] = [];
  let real = true;
  const keep = (slot: string, value: string, ok = true): string => {
    numbers.push(value);
    if (!ok) real = false;
    return slot;
  };
  const month = (y: string, m: string): string => keep('MONAT', `${y}-${m}`, Number(m) >= 1 && Number(m) <= 12);
  const day = (y: string, m: string, d: string): string => keep('TAG', `${y}-${pad(m)}-${pad(d)}`, realDay(`${y}-${pad(m)}-${pad(d)}`));
  const Y = '((?:19|20)\\d\\d)';
  // One pass from left to right, so the numbers keep their order; a digit or sign beside a number leaves it unread.
  const all = fixedPattern(`(?<![\\d./-])(?:${Y}-(\\d\\d)-(\\d\\d)|(\\d\\d?)\\.(\\d\\d?)\\.${Y}|${Y}-(\\d\\d)|(\\d\\d)\\.${Y}|${Y}/(\\d{4}|\\d\\d)|${Y})(?![\\d./-])`, 'g');
  const quarter = /^([qh][1-4])\//;
  const lead = quarter.exec(phrase)?.[0] ?? '';
  const out = phrase.slice(lead.length).replace(all, (whole: string, ...g: (string | undefined)[]) => {
    if (g[0] !== undefined) return day(g[0], g[1] as string, g[2] as string);
    if (g[5] !== undefined) return day(g[5], g[4] as string, g[3] as string);
    if (g[6] !== undefined) return month(g[6], g[7] as string);
    if (g[9] !== undefined) return month(g[9], g[8] as string);
    if (g[10] !== undefined) return keep('GJ', `${g[10]}/${g[11]}`);
    return keep('JJJJ', whole);
  });
  return real ? { phrase: lead + out, numbers } : undefined;
}

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const figures = [...Object.keys(TURNOVER), ...Object.keys(DEBTORS)].sort((a, b) => b.length - a.length).map(escape).join('|');
const COMPILED = SENTENCES.map((s) => ({
  sentence: s,
  pattern: fixedPattern(
    `^${s.text
      .replace(/\[([^\]]+)\] /g, '(?:(?:$1) )?')
      .replace(/\((?!\?)([^)]+)\) /g, '(?:$1) ')
      .replace('FIGURE', `(?<figure>${figures})`)
      .replace(/^PERIOD /, '(?<period>.+) ')
      .replace(/ PERIOD/, '(?: (?<period>.+))?')}$`,
  ),
}));

/** The question as the rows spell it: small letters, single blanks, one sign at the end gone. */
export const plainQuestion = (question: string): string =>
  normalizeText(question, 'NFC').toLowerCase().replace(/’/g, "'").replace(/\s+/g, ' ').trim().replace(/ ?[?!.]$/, '');

function periodRead(sentence: Sentence, kind: Kind | null, text: string | undefined, r: Omit<Read, 'numbers'>): QuestionRead | undefined {
  if (text === undefined) return kind === null ? { figure: 'revenue' } : undefined;
  const slots = slotsOf(text);
  const phrase = slots === undefined ? undefined : PERIODS.get(slots.phrase);
  if (slots === undefined || phrase === undefined) return undefined;
  if ((sentence.before === true && phrase.bare !== true) || (kind !== null && phrase.kind !== kind)) return undefined;
  if (phrase.kind === 'all') return { figure: 'revenue' };
  const read = { ...r, numbers: slots.numbers };
  const window = phrase.days(read);
  if (window === undefined) return undefined;
  const from = Number(window.from.slice(0, 4));
  return { figure: 'revenue', window, ...(phrase.names === true && !calendar(read) ? { year: `Geschäftsjahr ${from}/${String((from + 1) % 100).padStart(2, '0')}` } : {}) };
}

function dayRead(sentence: Sentence, figure: string, text: string | undefined, r: Omit<Read, 'numbers'>): QuestionRead | undefined {
  if (sentence.counts === true && DEBTORS[figure]?.count !== true) return undefined;
  if (text === undefined) return sentence.past === true ? undefined : { figure: 'open_items' };
  const slots = slotsOf(text);
  const day = slots === undefined ? undefined : DAYS.get(slots.phrase)?.({ ...r, numbers: slots.numbers });
  if (day === undefined || day > r.today || (sentence.past === true && day === r.today)) return undefined;
  return { figure: 'open_items', asOf: day };
}

/** What the question asks for, or undefined where it is none of the sentences this file knows. */
export function readQuestion(question: string, today: string, fiscalStart: string): QuestionRead | undefined {
  const text = plainQuestion(question);
  for (const { sentence, pattern } of COMPILED) {
    const found = pattern.exec(text)?.groups;
    const figure = found?.['figure'];
    if (found === undefined || figure === undefined) continue;
    const kind = TURNOVER[figure];
    const asked: QuestionFigure = kind === undefined ? 'open_items' : 'revenue';
    if (sentence.only !== undefined && sentence.only !== asked) continue;
    const period = sentence.says ?? found['period'];
    const read = kind === undefined ? dayRead(sentence, figure, period, { today, fiscalStart }) : periodRead(sentence, kind, period, { today, fiscalStart });
    if (read !== undefined) return read;
  }
  return undefined;
}
