/**
 * G04 item 17 (ruling A7, 23.12.2026): NUMBERS USED AFTER THE BACKUP. A restored company goes on from the backup, so it
 * hands out again what its source has given since. For each series that goes out to somebody this says the next number and
 * which later ones the source holds and the copy does not, and, by the rule in force, lets the series go on behind them.
 *
 * Every value is read off the rows the numbering itself reads. The source is read only. A series is told to, and moved for,
 * a caller who may open its list (`door`): in the source and in the copy, by the same check (critic F2). Series nobody
 * outside holds are named in the spec and left alone.
 */
import type { WorkspaceContext } from '../context.js';
import { continueReceiptNumbers, receiptLabel, usedReceiptNumbers } from '../cash/pos/shared.js';
import { NUMBER_SCHEME_KEY } from '../procurement/supplierReturn.js';
import { formatDocumentNumber, highestUsedNumber, nextDocumentValue, NUMBER_START_KEY, NUMBER_START_MAX, numbersInSeries, type NumberedDocumentType } from '../sales/documentNumbering.js';
import { continueD03Numbers, formatD03Number, usedD03Number, type D03Kind } from '../sales/salesOrders.js';
import { continueNumberStart, getSetting } from '../settings/settings.js';
import { fixedPattern } from '../text/pattern.js';

export const RESTORE_NUMBERS_SETTING = 'documents.restore_numbers';
export const RESTORE_NUMBERS_RULES = ['say', 'after_source'] as const;
export type RestoreNumbersRule = (typeof RESTORE_NUMBERS_RULES)[number];

/** The numbers a book holds: those TILL gave there, and those an import brought along. */
interface Held {
  readonly given: ReadonlySet<number>;
  readonly imported: ReadonlySet<number>;
}

/** One outgoing series as the copy will hand it out. A `place` is what it counts in: a year, a Kasse, or `ALL`. */
interface OutgoingSeries {
  readonly id: string;
  /** The verb that lists it: what a caller needs to be told of it. */
  readonly door: string;
  /** The highest number a book holds, per place. */
  used(ctx: WorkspaceContext): Map<string, number>;
  /** The numbers from `from` on that a book holds in a place. */
  held(ctx: WorkspaceContext, place: string, from: number): Held;
  /** The next number of the copy. */
  next(ctx: WorkspaceContext, place: string): number;
  text(place: string, value: number): string;
  /** Lets the copy go on with `value`; absent where a series has no start and no counter. */
  readonly goOn?: (ctx: WorkspaceContext, place: string, value: number, reason: string, now: string) => void;
  /** The highest value `goOn` can set. */
  readonly max?: number;
}

const ALL = 'all';
const NONE: ReadonlySet<number> = new Set();
const four = (n: number): string => String(n).padStart(4, '0');

/** A series whose counter gives every number once, in order: all from `from` to the last one were given. */
function countedTo(last: number, from: number): Held {
  return { given: new Set(Array.from({ length: Math.max(0, last - from + 1) }, (_, i) => from + i)), imported: NONE };
}

function documents(id: NumberedDocumentType, year: string): OutgoingSeries {
  return {
    id,
    door: 'list_number_ranges',
    used: (ctx) => new Map([[year, highestUsedNumber(ctx, id, year).value]]),
    held: (ctx, place, from) => numbersInSeries(ctx, id, place, from),
    next: (ctx, place) => nextDocumentValue(ctx, id, place),
    text: (place, value) => formatDocumentNumber(id, place, value),
    goOn: (ctx, _place, value, reason, now) => continueNumberStart(ctx, NUMBER_START_KEY[id], value, reason, now),
    max: NUMBER_START_MAX,
  };
}

/** Sales orders and delivery notes count in the book year of the act. */
function orders(id: D03Kind, year: string): OutgoingSeries {
  const used = (ctx: WorkspaceContext): Map<string, number> => new Map([[year, usedD03Number(ctx, id, year)]]);
  return {
    id,
    door: 'sales_order_list',
    used,
    held: (ctx, place, from) => countedTo(used(ctx).get(place) ?? 0, from),
    next: (ctx, place) => (used(ctx).get(place) ?? 0) + 1,
    text: (place, value) => formatD03Number(id, place, value),
    goOn: (ctx, place, value) => continueD03Numbers(ctx, id, place, value),
  };
}

/** The numbers of `table` that read as `form` (its last group the count, the first of two the year), per place. */
function numbersByForm(ctx: WorkspaceContext, table: 'purchase_order' | 'supplier_return', form: RegExp): Map<string, number[]> {
  const found = new Map<string, number[]>();
  for (const number of ctx.store.db.prepare(`SELECT number FROM ${table} WHERE workspace_id = ?`).pluck().all(ctx.workspaceId) as string[]) {
    const m = form.exec(number);
    if (m === null) continue;
    const place = m.length > 2 ? m[1]! : ALL;
    const there = found.get(place);
    if (there === undefined) found.set(place, [Number(m[m.length - 1])]);
    else there.push(Number(m[m.length - 1]));
  }
  return found;
}

/** A series read off its own rows, with no counter and no start: the next is the highest plus one. */
function byRows(id: string, door: string, table: 'purchase_order' | 'supplier_return', prefix: string, byYear: boolean): OutgoingSeries {
  const form = fixedPattern(byYear ? `^${prefix}-(\\d{4})-(\\d+)$` : `^${prefix}-(\\d+)$`);
  const used = (ctx: WorkspaceContext): Map<string, number> => new Map([...numbersByForm(ctx, table, form)].map(([place, all]) => [place, all.reduce((a, b) => Math.max(a, b), 0)]));
  return {
    id,
    door,
    used,
    held: (ctx, place, from) => ({ given: new Set((numbersByForm(ctx, table, form).get(place) ?? []).filter((n) => n >= from)), imported: NONE }),
    next: (ctx, place) => (used(ctx).get(place) ?? 0) + 1,
    text: (place, value) => (byYear ? `${prefix}-${place}-${four(value)}` : `${prefix}-${four(value)}`),
  };
}

/** `purchaseOrders.ts` `nextPoNumber`, read without taking one (held equal by a test). The order date is typed, so an earlier year counts too. */
function purchaseOrders(byYear: boolean): OutgoingSeries {
  if (byYear) return byRows('purchase_order', 'po_list', 'purchase_order', 'BE', true);
  return {
    ...byRows('purchase_order', 'po_list', 'purchase_order', 'PO', false),
    // The running scheme counts the rows and steps over a taken number.
    next: (ctx) => {
      const db = ctx.store.db;
      let n = (db.prepare('SELECT COUNT(*) FROM purchase_order WHERE workspace_id = ?').pluck().get(ctx.workspaceId) as number) + 1;
      while (db.prepare('SELECT 1 FROM purchase_order WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, `PO-${four(n)}`) !== undefined) n += 1;
      return n;
    },
  };
}

/** `supplierReturn.ts` `nextNumber`, the same way: it counts in the book year of the act. */
function supplierReturns(byYear: boolean, year: string): OutgoingSeries {
  const rows = byRows('supplier_return', 'supplier_return_list', 'supplier_return', 'RS', byYear);
  return byYear ? { ...rows, used: (ctx) => new Map([[year, rows.used(ctx).get(year) ?? 0]]) } : rows;
}

const RECEIPTS: OutgoingSeries = {
  id: 'cash_receipt',
  door: 'pos_sales_list',
  used: usedReceiptNumbers,
  held: (ctx, place, from) => countedTo(usedReceiptNumbers(ctx).get(place) ?? 0, from),
  next: (ctx, place) => (usedReceiptNumbers(ctx).get(place) ?? 0) + 1,
  text: (_place, value) => receiptLabel(value, false),
  goOn: (ctx, place, value) => continueReceiptNumbers(ctx, place, value),
};

/** Every series that goes out to somebody, invoices first, in the schemes the copy numbers by. */
function outgoingSeries(copy: WorkspaceContext, year: string): readonly OutgoingSeries[] {
  return [
    documents('invoice', year),
    documents('credit_note', year),
    documents('quote', year),
    documents('order', year),
    orders('sales_order', year),
    orders('delivery_note', year),
    orders('sales_agreement', year),
    purchaseOrders(getSetting<string>(copy, 'purchasing.number_scheme') === 'year'),
    supplierReturns(getSetting<string>(copy, NUMBER_SCHEME_KEY) !== 'count', year),
    RECEIPTS,
  ];
}

/** May the caller open the list behind a series (`door`) in one book? Asked of the source and of the copy alike. */
export type MayList = (door: string) => boolean;

/** The source as this caller may read it, or why nothing is known. */
export type NumberSource = { readonly ctx: WorkspaceContext; readonly mayList: MayList } | 'not_here' | 'not_readable';

/** Consecutive numbers, first and last; one number is both. */
export interface NumberRange {
  readonly from: string;
  readonly to: string;
}

/** One series in the answer of a restore. Without `next`, the caller may not open its list and is told nothing of it. */
export interface RestoredSeries {
  readonly series: string;
  /** The year it counts in, the name of the Kasse, or null for a series that counts on. */
  readonly place: string | null;
  readonly next?: string;
  /** Could the source's numbers of this series be read? */
  readonly sourceKnown: boolean;
  /** The numbers the source holds and the copy would give again: the first `RANGES_TOLD` ranges. */
  readonly sourceNumbers?: readonly NumberRange[];
  /** How many ranges more there are. */
  readonly sourceNumbersMore?: number;
  /** The last one of them all. */
  readonly sourceLast?: string;
  /** Where the series stood in the backup, when it goes on behind the source instead. */
  readonly movedFrom?: string;
}

export interface RestoredNumbers {
  readonly backupTakenAt: string | null;
  readonly source: 'read' | 'not_here' | 'not_readable';
  readonly rule: RestoreNumbersRule;
  readonly series: readonly RestoredSeries[];
}

/** What the copy's audit chain keeps of a restore that moved a series, or whose rule was chosen for this one call. */
export interface RestoredNumbersRecord {
  readonly backupTakenAt: string | null;
  readonly rule: RestoreNumbersRule;
  readonly by: 'setting' | 'call';
  readonly moved: readonly {
    readonly series: string;
    readonly place: string | null;
    readonly from: string;
    readonly to: string;
    readonly sourceNumbers: readonly NumberRange[];
    readonly sourceNumbersMore?: number;
  }[];
}

export interface RestoreNumbersPlan {
  /** What this caller is told; asked once the copy's seats are in place. */
  readonly answer: (mayListInCopy: MayList) => RestoredNumbers;
  readonly record: RestoredNumbersRecord | null;
  /** Moves the series; run after the restore row is in the chain. */
  readonly apply: () => void;
}

/** The most ranges one series names; the rest are counted. */
const RANGES_TOLD = 5;

function rangesOf(numbers: readonly number[], text: (value: number) => string): { sourceNumbers: NumberRange[]; sourceNumbersMore?: number } {
  const runs: [number, number][] = [];
  for (const n of numbers) {
    const last = runs.at(-1);
    if (last !== undefined && last[1] === n - 1) last[1] = n;
    else runs.push([n, n]);
  }
  const told = runs.slice(0, RANGES_TOLD).map(([a, b]) => ({ from: text(a), to: text(b) }));
  return { sourceNumbers: told, ...(runs.length > RANGES_TOLD ? { sourceNumbersMore: runs.length - RANGES_TOLD } : {}) };
}

/**
 * What the source holds and the copy does not, from the copy's next number on (critic F1): every number TILL gave there, and
 * an imported one only where the copy would run into it without a free number between. `free` is the first number behind
 * them that neither book holds.
 */
function againstSource(next: number, there: Held, own: Held): { again: number[]; free: number } {
  const mine = (n: number): boolean => own.given.has(n) || own.imported.has(n);
  const theirs = (n: number): boolean => !mine(n) && (there.given.has(n) || there.imported.has(n));
  const again = new Set([...there.given].filter((n) => n >= next && !mine(n)));
  const pass = (from: number): number => {
    let n = from;
    for (; mine(n) || theirs(n); n += 1) if (theirs(n)) again.add(n);
    return n;
  };
  pass(next);
  const free = pass(again.size === 0 ? next : [...again].reduce((a, b) => Math.max(a, b)) + 1);
  return { again: [...again].sort((a, b) => a - b), free };
}

/** Reads, and writes nothing. `copyPlace`: the id a Kasse of the source has in the copy (undefined: it came after the backup). */
export function planRestoreNumbers(input: {
  readonly copy: WorkspaceContext;
  readonly year: string;
  readonly now: string;
  readonly backupTakenAt: string | null;
  readonly source: NumberSource;
  readonly override: RestoreNumbersRule | undefined;
  readonly copyPlace: (registerId: string) => string | undefined;
}): RestoreNumbersPlan {
  const { copy, year, now, backupTakenAt, override } = input;
  const all = outgoingSeries(copy, year);
  const read = readSource(input.source, copy, all, input.copyPlace);
  const rule = override ?? (typeof read === 'string' ? 'say' : read.rule);
  const told: RestoredSeries[] = [];
  const moved: RestoredNumbersRecord['moved'][number][] = [];
  const steps: (() => void)[] = [];
  for (const s of all) {
    const there = typeof read === 'string' ? NOT_ASKED : read.held.get(s.id);
    if (there === undefined) continue; // no right in the source: nothing is said and nothing moves
    const here = s.used(copy);
    const row = (place: string | null, next: string): RestoredSeries => ({ series: s.id, place, next, sourceKnown: there !== NOT_ASKED });
    for (const place of [...new Set([...here.keys(), ...there.places.keys()])].sort()) {
      const next = s.next(copy, place);
      const name = placeName(copy, s, place);
      const { again, free } = againstSource(next, there.places.get(place) ?? NOTHING, s.held(copy, place, next));
      // In use here or ahead there; the invoices always, because they are what a person asks for first.
      if (again.length === 0 && (here.get(place) ?? 0) === 0 && s.id !== 'invoice') continue;
      const from = s.text(place, next);
      if (again.length === 0) {
        told.push(row(name, from));
        continue;
      }
      const ranges = rangesOf(again, (n) => s.text(place, n));
      const said = { ...ranges, sourceLast: s.text(place, again.at(-1)!) };
      const { goOn } = s;
      if (rule !== 'after_source' || goOn === undefined || free > (s.max ?? Infinity)) {
        told.push({ ...row(name, from), ...said });
        continue;
      }
      const to = s.text(place, free);
      told.push({ ...row(name, to), ...said, movedFrom: from });
      moved.push({ series: s.id, place: name, from, to, ...ranges });
      steps.push(() => goOn(copy, place, free, reasonOf(ranges, backupTakenAt, to), now));
    }
    // A Kasse opened since the backup is not in the copy: one opened there starts at the same number (critic F3).
    for (const k of there.newKassen) {
      const text = (n: number): string => s.text('', n);
      const again = [...k.held.given];
      told.push({ ...row(k.name, text(1)), ...rangesOf(again, text), sourceLast: text(again.at(-1)!) });
    }
  }
  const withheld = (s: OutgoingSeries): RestoredSeries => ({ series: s.id, place: null, sourceKnown: false });
  return {
    answer: (mayListInCopy) => ({
      backupTakenAt,
      source: typeof read === 'string' ? read : 'read',
      rule,
      series: all.flatMap((s) => {
        const open = (typeof read === 'string' || read.held.has(s.id)) && mayListInCopy(s.door);
        return open ? told.filter((x) => x.series === s.id) : [withheld(s)];
      }),
    }),
    record: moved.length === 0 && override === undefined ? null : { backupTakenAt, rule, by: override === undefined ? 'setting' : 'call', moved },
    apply: () => {
      for (const step of steps) step();
    },
  };
}

/** The reason on the start setting: which numbers the source holds, and nothing it does not (critic F1). */
function reasonOf(ranges: { sourceNumbers: readonly NumberRange[]; sourceNumbersMore?: number }, backupTakenAt: string | null, to: string): string {
  const list = ranges.sourceNumbers.map((r) => (r.from === r.to ? r.from : `${r.from} to ${r.to}`)).join(', ');
  const more = ranges.sourceNumbersMore === undefined ? '' : ` and ${ranges.sourceNumbersMore} ranges more`;
  return `restore: the source holds ${list}${more}, which the backup${backupTakenAt === null ? '' : ` of ${backupTakenAt}`} does not, so this series goes on with ${to}`;
}

/** What the source holds of one series: by the place it has in the copy, and the Kassen the copy does not have. */
interface SourceHeld {
  readonly places: ReadonlyMap<string, Held>;
  readonly newKassen: readonly { readonly name: string | null; readonly held: Held }[];
}

const NOTHING: Held = { given: NONE, imported: NONE };
const NOT_ASKED: SourceHeld = { places: new Map(), newKassen: [] };

/** `held` has no entry for a series whose list the caller may not open there. */
interface SourceNumbers {
  readonly rule: RestoreNumbersRule;
  readonly held: ReadonlyMap<string, SourceHeld>;
}

/** The numbers of the source and the rule it has now. A ledger that cannot answer (another shape, damaged) is not readable, never a failed restore. */
function readSource(source: NumberSource, copy: WorkspaceContext, all: readonly OutgoingSeries[], copyPlace: (registerId: string) => string | undefined): SourceNumbers | 'not_here' | 'not_readable' {
  if (typeof source === 'string') return source;
  const { ctx, mayList } = source;
  const heldThere = (s: OutgoingSeries): SourceHeld => {
    const places = new Map<string, Held>();
    const newKassen: { name: string | null; held: Held }[] = [];
    for (const [place, used] of s.used(ctx)) {
      const at = s === RECEIPTS ? copyPlace(place) : place;
      if (at !== undefined) places.set(at, s.held(ctx, place, s.next(copy, at)));
      else if (used > 0) newKassen.push({ name: placeName(ctx, s, place), held: s.held(ctx, place, 1) });
    }
    return { places, newKassen };
  };
  try {
    const rule = getSetting<RestoreNumbersRule>(ctx, RESTORE_NUMBERS_SETTING);
    return { rule, held: new Map(all.filter((s) => mayList(s.door)).map((s) => [s.id, heldThere(s)])) };
  } catch {
    return 'not_readable';
  }
}

function placeName(book: WorkspaceContext, s: OutgoingSeries, place: string): string | null {
  if (place === ALL) return null;
  if (s !== RECEIPTS) return place;
  return (book.store.db.prepare('SELECT name FROM cash_register WHERE workspace_id = ? AND id = ?').pluck().get(book.workspaceId, place) as string | undefined) ?? null;
}
