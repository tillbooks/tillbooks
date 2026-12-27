/**
 * WHAT THE ENGINE ANSWERS TO ONE QUESTION, asked whole and shown whole: the price and its steps (`price_explain`), then every price of the
 * item (`price_rules_list`), then in one `price_sheet` what others pay, what it costs on the days it can change and at the quantities
 * where it can. No price is worked out here: a rule only says whom, which day and which quantity to ask about.
 *
 * What the engine does not know is not said: an item whose own price was never entered (`own` false, the item page's rule) answers 0,
 * and that 0 is no price.
 */
import { isErr, type Err, type RestResponse } from '../../lib/client';
import { rows } from '../Items/page/useRead';
import { inUnit, nextDay, type Question, type UnitOf } from './question';

type Row = Record<string, unknown>;
export type Call = (action: string, input: Row) => Promise<RestResponse>;

export interface Step {
  kind: 'price' | 'sum' | 'percent' | 'amount' | 'unit';
  source: string;
  name: { en: string; de: string };
  priceListId?: string;
  priceRowId?: string;
  bp?: number;
  amountMinor?: number;
  factor?: { num: number; den: number };
  validFrom?: string;
  validTo?: string;
  minQtyMilli?: number;
  beforeMinor: number | null;
  effectMinor: number | null;
  afterMinor: number;
  perUnit: string | null;
  /** The same per unit asked, where `perUnit` is another one and the amount is whole in it. */
  asked?: { afterMinor: number; effectMinor: number | null };
}

export interface NotUsed {
  reason: string;
  source: string;
  name: { en: string; de: string };
  priceListId?: string;
  priceRowId?: string;
  priceMinor?: number;
  bp?: number;
  amountMinor?: number;
  currency?: string;
  perUnit?: string | null;
  askedMinor?: number;
  from?: string;
  until?: string;
  minQtyMilli?: number;
}

/** From one day to another, both counted. */
interface Days {
  from: string;
  to: string;
}

export interface Rule {
  id: string;
  name: string;
  /** `live`: it counts on its days. Every other (it waits, it was refused) only lends its name. */
  state?: string;
  priceListId?: string;
  kind?: string;
  priceMinor?: number;
  who: { contactId?: string; segment?: string };
  where?: { warehouseId?: string };
  unit: string | null;
  minQtyMilli: number | null;
  from: string | null;
  to: string | null;
  /** Days between `from` and `to` on which another row counts, in order. */
  except?: Days[];
  off?: unknown;
  unread?: boolean;
  archived?: boolean;
}

/** A price; `minor` null: there is none here. */
export interface Asked {
  minor: number | null;
  currency: string;
}
export type Other = Asked & { key: string; contactId?: string; segment?: string };
export type Change = Asked & { day: string; name: string | null; ends: boolean };
export type Many = Asked & { milli: number };

export interface Facts {
  price: Asked & { unit: string | null; day: string };
  steps: Step[];
  notUsed: NotUsed[];
  rules: Rule[];
  /** Of a customer in several groups the lowest group price counts, not the group named first (`items.price.segment_order`). */
  lowestGroup: boolean;
  others: Other[];
  changes: Change[];
  many: Many[];
}

export type Answer = { ok: true; facts: Facts } | { ok: false; error: Err };

/** The stretches of days on which a rule counts: its window without what `except` takes out. */
export function stretchesOf(r: Pick<Rule, 'from' | 'to' | 'except'>): { from: string | null; to: string | null }[] {
  let from = r.from;
  const before = (r.except ?? []).map((e) => {
    const stretch = { from, to: nextDay(e.from, -1) };
    from = nextDay(e.to);
    return stretch;
  });
  return [...before, { from, to: r.to }];
}

const CELLS = 1000;

/** Every page of a list, not only the first. */
async function everyRule(call: Call, input: Row): Promise<{ all: Rule[]; lowestGroup: boolean } | Err> {
  const found: Rule[] = [];
  let lowestGroup = false;
  let offset: number | null = 0;
  while (offset !== null) {
    const { body }: RestResponse = await call('price_rules_list', { ...input, limit: 1000, offset });
    if (isErr(body)) return body;
    found.push(...rows<Rule>((body as Row).rules));
    lowestGroup = (body as Row).segmentOrder === 'lowest_price';
    offset = typeof (body as Row).nextOffset === 'number' ? ((body as Row).nextOffset as number) : null;
  }
  return { all: found, lowestGroup };
}

export async function askPrice(call: Call, workspaceId: string, q: Question & { item: string }, units: readonly UnitOf[], segments: readonly string[], own = true): Promise<Answer> {
  const book = { workspaceId };
  const said = (await call('price_explain', { ...book, itemId: q.item, quantityMilli: q.milli, ...(q.contact === null ? {} : { contactId: q.contact }), ...(q.unit === null ? {} : { unit: q.unit }), ...(q.at === null ? {} : { at: q.at }) })).body;
  if (isErr(said)) return { ok: false, error: said };
  const a = said as Row;
  const listed = await everyRule(call, { ...book, itemId: q.item });
  if ('error' in listed) return { ok: false, error: listed };
  const { all, lowestGroup } = listed;
  const live = all.filter((r) => r.state === undefined || r.state === 'live');
  // A list may give it away for 0.00: that is a price. The item's own missing one, or a percent of it, is none.
  const given = live.some((r) => r.priceListId !== undefined && r.kind === 'price' && r.priceMinor === 0);
  const known = (minor: unknown, source: unknown): number | null => (typeof minor !== 'number' || (!own && minor === 0 && (source === 'base' || !given)) ? null : minor);
  const price = { minor: known(a.priceMinor, a.source), currency: a.currency as string, unit: (a.unit as string | null | undefined) ?? null, day: a.day as string };
  const rules = live.filter((r) => r.off === undefined && r.unread !== true && r.archived !== true && r.where?.warehouseId === undefined);
  const counts = (r: Rule) => stretchesOf(r).some((d) => (d.from === null || d.from <= price.day) && (d.to === null || d.to >= price.day));

  // Who has a price of their own on this day.
  const people = [...new Set(rules.filter(counts).flatMap((r) => r.who.contactId ?? []))].filter((id) => id !== q.contact);
  const groups = [...new Set(rules.filter(counts).flatMap((r) => r.who.segment ?? []))];

  // What can price this customer: their own, their groups', everybody's.
  const same = (x: string, y: string) => x.toLocaleLowerCase('de-CH') === y.toLocaleLowerCase('de-CH');
  const mine = rules.filter((r) => (r.who.contactId === undefined ? r.who.segment === undefined || segments.some((s) => same(s, r.who.segment!)) : r.who.contactId === q.contact));
  const days = [...new Set(mine.flatMap(stretchesOf).flatMap((d) => [...(d.from !== null && d.from > price.day ? [d.from] : []), ...(d.to !== null && d.to >= price.day ? [nextDay(d.to)] : [])]))].sort();
  const main: UnitOf = { unit: '', num: 1, den: 1 };
  const of = (unit: string | null) => units.find((u) => u.unit === unit) ?? main;
  const least = (r: Rule) => (r.minQtyMilli === null ? 0 : inUnit(r.minQtyMilli, of(r.unit), of(q.unit)));
  const quantities = [...new Set(mine.filter(counts).map(least))].filter((m) => m > q.milli).sort((x, y) => x - y);

  const at = { at: price.day, quantityMilli: q.milli };
  const who = q.contact === null ? {} : { contactId: q.contact };
  const columns: Row[] = [
    ...(q.contact === null ? [] : [at]),
    ...groups.map((segment) => ({ ...at, segment })),
    ...people.map((contactId) => ({ ...at, contactId })),
    ...days.map((day) => ({ ...who, at: day, quantityMilli: q.milli })),
    ...quantities.map((quantityMilli) => ({ ...who, at: price.day, quantityMilli })),
  ];
  const cells: (Asked & { source: string })[] = [];
  for (let i = 0; i < columns.length; i += CELLS) {
    const { body } = await call('price_sheet', { ...book, items: [q.item], columns: columns.slice(i, i + CELLS), ...(q.unit === null ? {} : { unit: q.unit }) });
    if (isErr(body)) return { ok: false, error: body };
    cells.push(...rows<Row>(rows<{ cells: Row[] }>((body as Row).rows)[0]?.cells).map((c) => ({ minor: known(c.priceMinor, c.source), currency: (c.currency as string | undefined) ?? price.currency, source: String(c.source ?? '') })));
  }
  let n = 0;
  const next = () => cells[n++]!;
  const everybody: Other[] = q.contact === null ? [] : [{ key: 'all', ...next() }];
  // A price only from a quantity that is not reached answers with the item's own: that is not a price of theirs.
  const theirs = (o: Asked & { source: string }) => o.source !== 'base';
  const byGroup = groups.map((segment) => ({ key: `s:${segment}`, segment, ...next() })).filter(theirs);
  const byPerson = people.map((contactId) => ({ key: `c:${contactId}`, contactId, ...next() })).filter(theirs);

  let last: Asked = price;
  const news = <T extends Asked>(x: T): T[] => {
    if (x.minor === last.minor && x.currency === last.currency) return [];
    last = x;
    return [x];
  };
  // A price from a quantity that is not asked for can be no reason.
  const reached = mine.filter((r) => least(r) <= q.milli);
  const changes = days.flatMap((day) => {
    const starts = reached.filter((r) => stretchesOf(r).some((d) => d.from === day));
    const stops = reached.filter((r) => stretchesOf(r).some((d) => d.to !== null && nextDay(d.to) === day));
    // Named only where one price alone can be the reason: one that begins, or the one that ends where none begins. A price of the
    // group that begins on the day the customer's own ends is not the only one.
    const alone = starts.length === 1 && stops.every((r) => r.who.contactId === starts[0]!.who.contactId && r.who.segment === starts[0]!.who.segment);
    const why = alone ? starts[0]! : starts.length === 0 && stops.length === 1 ? stops[0]! : null;
    return news({ day, name: why === null || why.priceListId === undefined ? null : why.name, ends: starts.length === 0, ...pick(next()) });
  });
  last = price;
  const many = quantities.flatMap((milli) => news({ milli, ...pick(next()) }));
  return { ok: true, facts: { price, steps: rows(a.steps), notUsed: rows(a.notUsed), rules: [...live, ...all.filter((r) => !live.includes(r))], lowestGroup, others: [...everybody, ...byGroup, ...byPerson], changes, many } };
}

const pick = ({ minor, currency }: Asked): Asked => ({ minor, currency });
