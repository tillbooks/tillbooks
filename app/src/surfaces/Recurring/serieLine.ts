/**
 * What the Serie form says about one line, and the only place that decides it (`docs/planning/lane-rulings/
 * serie-line-units-cut.md`). A line keeps its id through a save, and what the form does not say, the engine keeps as
 * stored: right for the unit in every case but one, the field a person emptied.
 */
import { itemUnitsOf, lineUnitTriple, stockUnitIn, typedUnitTriple, type ItemUnitsAnswer } from '../../lib/lineUnitTriple';
import type { PickerItem } from '../Documents/ItemPicker';
import type { ScheduleLineDto } from './Recurring';
import { parsePriceMinor, parseQuantityMilli, type EditorLine } from './RecurringEditor';

/** What a line of the form becomes for the verb. */
export type SerieLinePayload = Record<string, unknown> & { unitPriceMinor?: number; fillFromItem?: true };

export interface SerieLineFacts {
  /** The articles the form knows, for their stock unit. One that is archived is not among them. */
  catalog: readonly { id: string; unit?: string | null }[] | null;
  /** The answer of `item_unit_list` for the articles that need it (`unitsToSay`). */
  units: ReadonlyMap<string, ItemUnitsAnswer | null>;
  /** A line left without a text carries the name of the Serie (F-03, J3.8). */
  fallbackDescription: string;
  /** A stored Serie: only its lines have an id to send. */
  stored: boolean;
}

/** A stored line as the form holds it. */
export const asForm = (line: ScheduleLineDto): EditorLine => {
  const unit = typeof line.unit === 'string' ? line.unit : '';
  // D234 W3 (US-A12.12): the item is kept across an edit, so its account still books.
  const item = typeof line.itemId === 'string' && line.itemId !== '' ? { itemId: line.itemId } : {};
  return {
    description: line.description ?? '',
    quantity: String((line.quantityMilli ?? 1000) / 1000),
    unitPrice: (line.unitPriceMinor / 100).toFixed(2),
    taxCode: line.taxCode ?? '',
    ...item,
    ...(unit !== '' ? { unit } : {}),
    ...(typeof line.id === 'string' ? { lineId: line.id } : {}),
    read: { ...item, unit, ...(unit !== '' && typeof line.unitNum === 'number' && typeof line.unitDen === 'number' ? { stamp: { unit, unitNum: line.unitNum, unitDen: line.unitDen } } : {}) },
  };
};

/** A one-off line. One stored without an id has nothing to be known by, so it goes back with everything it was read with. */
export const oneOffAsForm = (line: ScheduleLineDto): EditorLine => ({ ...asForm(line), ...(line.id === undefined && line.discount !== undefined ? { discount: line.discount } : {}) });

const unitOf = (line: EditorLine): string => (line.unit ?? '').trim();
const itemOf = (line: { itemId?: string }): string | null => (line.itemId !== undefined && line.itemId !== '' ? line.itemId : null);
const underId = (line: EditorLine): boolean => typeof line.lineId === 'string';

/** What the line was read with, while it is of the same article. */
const readOf = (line: EditorLine): EditorLine['read'] => (line.read !== undefined && itemOf(line.read) === itemOf(line) ? line.read : undefined);

/** The unit stands as it was read: with its factor, or as a text the stored line of this id already has. */
const asRead = (line: EditorLine): boolean => {
  const read = readOf(line);
  return read !== undefined && unitOf(line) !== '' && read.unit === unitOf(line) && (read.stamp !== undefined || underId(line));
};

/** The unit held a text when the line was read and holds none now. */
const unitEmptied = (line: EditorLine): boolean => unitOf(line) === '' && (readOf(line)?.unit ?? '') !== '';

const stockUnitOf = (itemId: string, facts: SerieLineFacts): string | null => stockUnitIn(facts.catalog, itemId) ?? facts.units.get(itemId)?.stockUnit ?? null;

/**
 * What the save has to know about units, read once per article: of a unit somebody typed, and of a line without one whose
 * article the form does not know. A line that goes back as read needs nothing.
 */
export async function unitsToSay(lines: readonly EditorLine[], catalog: SerieLineFacts['catalog'], ask: (itemId: string) => Promise<unknown>): Promise<SerieLineFacts['units']> {
  const articles = new Set(lines.filter((line) => itemOf(line) !== null && (unitOf(line) !== '' ? !asRead(line) : stockUnitIn(catalog, line.itemId) === undefined)).map((line) => line.itemId as string));
  return new Map(await Promise.all([...articles].map(async (itemId) => [itemId, itemUnitsOf(await ask(itemId))] as const)));
}

/**
 * An article picked on a line: the engine fills it at the save. Another article does not take over the unit of the one
 * before; the stored article picked again after another one gets its unit back as it was read.
 */
export function pickedLine(line: EditorLine, item: PickerItem): Partial<EditorLine> {
  const before = itemOf(line);
  const unit = before === null || before === item.id ? {} : { unit: line.read !== undefined && itemOf(line.read) === item.id ? line.read.unit : '' };
  return { itemId: item.id, description: item.name, unitPrice: '', fill: true, ...unit, ...(item.defaultTaxCode ? { taxCode: item.defaultTaxCode } : {}) };
}

/**
 * The unit keys (design v4.4 section 6, `lineUnitTriple.ts`). A unit in the field goes back as read, or as typed with its
 * live factor. A field without one says nothing on a picked line, which sends no price, unless it was emptied: then the
 * name of the stock unit. A line that sends its price names the unit of it, the stock unit at 1/1; only a text emptied
 * under its id says nothing, because the engine keeps that text for the stock unit's name.
 */
function unitKeys(line: EditorLine, facts: SerieLineFacts): object {
  const name = unitOf(line);
  const itemId = itemOf(line);
  if (itemId === null) return name !== '' ? { unit: name } : {};
  if (asRead(line)) return lineUnitTriple(line.read?.stamp, undefined, name);
  if (name !== '') return typedUnitTriple(facts.units.get(itemId), name);
  const stock = stockUnitOf(itemId, facts);
  if (line.fill === true) return unitEmptied(line) && stock !== null ? { unit: stock } : {};
  if (unitEmptied(line) && underId(line) && line.read?.stamp === undefined) return {};
  return lineUnitTriple(undefined, stock);
}

export function serieLinePayload(line: EditorLine, facts: SerieLineFacts): SerieLinePayload {
  const milli = parseQuantityMilli(line.quantity);
  const itemId = itemOf(line);
  const text = line.description.trim() || facts.fallbackDescription;
  const same = {
    ...(facts.stored && line.lineId !== undefined ? { id: line.lineId } : {}),
    ...(itemId !== null ? { itemId } : {}),
    quantityMilli: milli ?? -1,
    ...unitKeys(line, facts),
    ...(line.taxCode !== '' ? { taxCode: line.taxCode } : {}),
  };
  // D234 W3 (US-A12.12): a just-picked line is filled by the engine, once (Artikel's one filler): text and price are the article's.
  if (line.fill === true && itemId !== null) return { ...same, fillFromItem: true };
  return {
    ...same,
    ...(text !== '' ? { description: text } : {}),
    ...(line.discount !== undefined ? { discount: line.discount } : {}),
    unitPriceMinor: parsePriceMinor(line.unitPrice) ?? -1,
  };
}

const filledIn = (line: EditorLine): boolean => line.unitPrice.trim() !== '' || line.description.trim() !== '' || line.fill === true;

/** The first line of a list whose quantity cannot be read, or -1. Left out, a stored line would keep the old one and a new one take 1. */
export const unreadQuantity = (list: readonly EditorLine[]): number => list.findIndex((line) => filledIn(line) && parseQuantityMilli(line.quantity) === null);

/** The lines of a list a person filled in. */
export function serieLines(list: readonly EditorLine[], facts: SerieLineFacts): SerieLinePayload[] {
  return list.filter(filledIn).map((line) => serieLinePayload(line, facts));
}
