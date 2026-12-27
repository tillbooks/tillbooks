/**
 * THE ONE READING OF `item_unit_moves` INTO ROWS (D00 US-D00.37, US-D00.80; the design of 26.12.2026 after three failed checks,
 * docs/planning/lane-rulings/item-units.md).
 *
 * The agent's answers «what does a planned size change» and «which open lines keep their size» are this function and nothing else.
 * It takes the typed answer of the verb, no context and no store, so it can say nothing the verb did not say to that person.
 *
 * THE MIRROR RULE. Every record of the answer (a unit, a price, a pack, a written line, a set) gives exactly one row, and no record
 * is left out. The key of a row depends only on the list its record stands in, never on a value: nothing is judged here. A side of
 * a price becomes one value through one function over that whole side (`chargedOf`), and no value is put together from two records.
 *
 * WHOLE BY CONSTRUCTION. The tables at the foot name every field of every record: the value of the row that carries it, or the
 * reason it is not said. They are typed over the verb's own types, so a field the verb gains fails the type check until somebody
 * decides. `test/sales/moves-rows-check.mjs` then changes every field of real answers one by one and holds that exactly
 * the value named here changes, and beside it only the unit of a quantity (`also`).
 */
import type { ChargedSide, ItemUnitMovesAnswer, MovedPack, MovedPrice, MovedSet, MovedUnit, Source, WrittenLine } from './itemUnitMoves.js';

export interface SizeValue {
  num: number;
  den: number;
}
/** One side of a price as the verb says it. `minor` null: a line is refused on that side, and `refused` is the code of the refusal. */
export interface ChargedValue {
  minor: number | null;
  currency: string | null;
  refused: string | null;
  /** Whose price this side is, and the name of its list where it is one of a list; null: a refusal that does not say whose. */
  by: Source | null;
  list: string | null;
  /** A line takes only multiples of so many of this unit (one that is a fraction of the main unit; null: the main unit); null: any quantity. */
  step: { count: number; unit: string | null } | null;
  /** The item is a set that costs the sum of its parts. */
  kit: boolean;
  /** The price as it is stated, and the unit it is stated in (null: the main unit). */
  stated: { minor: number; unit: string | null } | null;
}
/** Whose price a row is about: the item's own, its price for returned goods, or a list by its name (`group`: for the price group). */
export interface PayerValue {
  source: Source;
  name: string | null;
  group: string | null;
  /** For customers in these segments together. */
  segments: readonly string[];
}
/**
 * The quantities a figure holds for, in `unit` (null: the main unit): from `from` on (0: from the first), below `below` where it ends.
 * `unit` is the unit a line is written in. For a figure worked out from another unit that is the other unit, not the one of the figure.
 */
export interface RangeValue {
  from: number;
  below: number | null;
  unit: string | null;
}

/** The refusals of the price door a side may carry. The Studio has a word for each, and one for a code that is not here. */
export const PRICE_REFUSALS = ['unit_conversion_inexact', 'no_price_row', 'item_archived', 'set_component_currency', 'currency_mismatch', 'unit_factor_changed', 'unit_factor_invalid', 'invalid_price', 'invalid_input', 'not_found', 'setting_off'] as const;

export type MovesRow =
  | { say: 'size_changes'; values: { unit: string; from: SizeValue; to: SizeValue; day: string | null } }
  | { say: 'price_moves'; values: { payer: PayerValue; range: RangeValue; unit: string | null; workedOutFrom: string; from: ChargedValue; to: ChargedValue; day: string | null } }
  | { say: 'pack_on_day'; values: { supplier: string; unit: string; size: SizeValue; since: string; follows: boolean; day: string | null } }
  | { say: 'written_line'; values: { record: string; type: string; rhythm: string; number: string; name: string; date: string | null; count: number; unit: string; size: SizeValue; day: string | null } }
  | { say: 'set_moves'; values: { name: string; itemId: string; day: string | null } }
  | { say: 'payers_more'; values: { count: number; day: string | null } }
  | { say: 'written_more'; values: { count: number; named: number; day: string | null } }
  | { say: 'written_withheld'; values: { day: string | null } };

/** One side, whole. */
export function chargedOf(side: ChargedSide, lineUnit: string | null): ChargedValue {
  return {
    minor: side.priceMinor,
    currency: side.currency,
    refused: side.error ?? null,
    by: side.by,
    list: side.listName ?? null,
    step: side.quantityStepMilli === undefined ? null : { count: side.quantityStepMilli / 1000, unit: lineUnit },
    kit: side.kit === true,
    stated: side.stated === undefined ? null : { minor: side.stated.minor, unit: side.stated.unit },
  };
}

const unitRow = (u: MovedUnit, day: string | null): MovesRow => ({ say: 'size_changes', values: { unit: u.unit, from: { num: u.from.num, den: u.from.den }, to: { num: u.to.num, den: u.to.den }, day } });
const priceRow = (p: MovedPrice, day: string | null): MovesRow => ({
  say: 'price_moves',
  values: {
    payer: { source: p.source, name: p.name ?? null, group: p.priceGroup ?? null, segments: p.segments ?? [] },
    range: { from: (p.fromQtyMilli ?? 0) / 1000, below: p.belowQtyMilli === undefined ? null : p.belowQtyMilli / 1000, unit: p.workedOutFrom ?? p.unit },
    unit: p.unit,
    workedOutFrom: p.workedOutFrom ?? '',
    from: chargedOf(p.from, p.workedOutFrom ?? p.unit),
    to: chargedOf(p.to, p.workedOutFrom ?? p.unit),
    day,
  },
});
const packRow = (p: MovedPack, day: string | null): MovesRow => ({ say: 'pack_on_day', values: { supplier: p.supplierName ?? '', unit: p.unit, size: { num: p.factor, den: 1 }, since: p.validFrom, follows: p.follows, day } });
const writtenRow = (l: WrittenLine, day: string | null): MovesRow => ({
  say: 'written_line',
  values: { record: l.kind, type: l.type ?? '', rhythm: l.interval ?? '', number: l.number ?? '', name: l.contactName ?? '', date: l.date, count: l.quantityMilli / 1000, unit: l.unit, size: { num: l.num, den: l.den }, day },
});
const setRow = (s: MovedSet, day: string | null): MovesRow => ({ say: 'set_moves', values: { name: s.name, itemId: s.itemId, day } });

/**
 * The rows of one answer, in the order of the verb: units, prices, packs, written lines, sets, then what the verb did not name.
 * The three rows at the end stand only where their figure is above 0 (or the lines are withheld): an answer without any record gives no row.
 */
export function movesInRows(a: ItemUnitMovesAnswer): MovesRow[] {
  const day = a.day;
  return [
    ...a.units.map((u) => unitRow(u, day)),
    ...a.prices.map((p) => priceRow(p, day)),
    ...a.packs.map((p) => packRow(p, day)),
    ...a.written.map((l) => writtenRow(l, day)),
    ...a.sets.map((s) => setRow(s, day)),
    ...(a.payersLeft > 0 ? [{ say: 'payers_more' as const, values: { count: a.payersLeft, day } }] : []),
    ...(a.writtenCount > a.written.length ? [{ say: 'written_more' as const, values: { count: a.writtenCount, named: a.written.length, day } }] : []),
    ...(a.withheld === undefined ? [] : [{ say: 'written_withheld' as const, values: { day } }]),
  ];
}

// --- every field of every record: where it is said, or why not --------------------------------------------------------

/** The value of the record's own row that carries a field. */
export interface Carried {
  readonly as: string;
  /** Values that name the unit of a quantity of their own from this field. */
  readonly also?: readonly string[];
}
/** A field that stands in every row of the answer. */
export interface InEvery {
  readonly inEvery: string;
}
/** A field at the head that has a row of its own, standing only where there is something to say. */
export interface OwnRow {
  readonly row: MovesRow['say'];
  readonly as: string | null;
}
type Field = Carried | string;
const as = (name: string): Carried => ({ as: name });

export const MOVES_FIELDS = {
  answer: {
    itemId: 'the item that was asked about',
    stockUnit: 'the main unit: the answer of item_answer says it itself (`unit`), and a row names a unit only where it is another one',
    day: { inEvery: 'day' },
    days: 'every planned day is asked by itself and answered with its own rows',
    asked: 'what the caller sent, not a figure of the book',
    units: 'a list: one row size_changes per record',
    prices: 'a list: one row price_moves per record',
    payersLeft: { row: 'payers_more', as: 'count' },
    packs: 'a list: one row pack_on_day per record',
    written: 'a list: one row written_line per record',
    writtenCount: { row: 'written_more', as: 'count' },
    withheld: { row: 'written_withheld', as: null },
    sets: 'a list: one row set_moves per record',
    onHand: 'the stock belongs to item_stock (unit_stock says it); this sum has no day',
  } satisfies Record<keyof Required<ItemUnitMovesAnswer>, InEvery | OwnRow | string>,
  unit: { unit: as('unit'), from: as('from'), to: as('to') } satisfies Record<keyof Required<MovedUnit>, Field>,
  price: {
    source: as('payer'),
    priceListId: 'an id; the list is said by its name',
    name: as('payer'),
    priceGroup: as('payer'),
    segments: as('payer'),
    unit: { as: 'unit', also: ['range', 'from', 'to'] },
    from: as('from'),
    to: as('to'),
    fromQtyMilli: as('range'),
    belowQtyMilli: as('range'),
    workedOutFrom: { as: 'workedOutFrom', also: ['range', 'from', 'to'] },
  } satisfies Record<keyof Required<MovedPrice>, Field>,
  /** Of one side: all of it is one value, `from` or `to`. */
  side: {
    priceMinor: as('minor'),
    currency: as('currency'),
    error: as('refused'),
    quantityStepMilli: as('step'),
    by: as('by'),
    priceListId: 'an id; the list is said by its name',
    listName: as('list'),
    kit: as('kit'),
    stated: as('stated'),
  } satisfies Record<keyof Required<ChargedSide>, Field>,
  pack: {
    supplierContactId: 'an id; the supplier is said by name',
    supplierName: as('supplier'),
    unit: as('unit'),
    factor: as('size'),
    validFrom: as('since'),
    follows: as('follows'),
  } satisfies Record<keyof Required<MovedPack>, Field>,
  written: {
    kind: as('record'),
    id: 'an id; the record is said by its number',
    type: as('type'),
    interval: as('rhythm'),
    number: as('number'),
    contactId: 'an id; the contact is said by name',
    contactName: as('name'),
    date: as('date'),
    unit: as('unit'),
    quantityMilli: as('count'),
    num: as('size'),
    den: as('size'),
  } satisfies Record<keyof Required<WrittenLine>, Field>,
  set: { itemId: as('itemId'), name: as('name') } satisfies Record<keyof Required<MovedSet>, Field>,
} as const;
