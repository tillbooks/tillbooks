/** The question of the page: who, how much, of what, on which day. It lives in the address, so it can be kept, sent and gone back to. */
import { milliToQtyInput } from '../Items/model';
import { quantity } from '../Items/page/itemFields';

export interface Question {
  item: string | null;
  /** null: everybody. */
  contact: string | null;
  milli: number;
  /** null: the unit the item is sold in. */
  unit: string | null;
  /** null: today. */
  at: string | null;
}

/** One unit of an item, and how many of its main unit it is. */
export interface UnitOf {
  unit: string;
  num: number;
  den: number;
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const kept = (value: string | null): string | null => (value === null || value === '' ? null : value);

export function questionOf(search: URLSearchParams): Question {
  const milli = Number(search.get('qty') ?? '1000');
  const at = search.get('at');
  return { item: kept(search.get('item')), contact: kept(search.get('contact')), milli: Number.isSafeInteger(milli) && milli > 0 ? milli : 1000, unit: kept(search.get('unit')), at: at !== null && ISO.test(at) ? at : null };
}

export function addressOf(q: Question): URLSearchParams {
  const next = new URLSearchParams();
  if (q.contact !== null) next.set('contact', q.contact);
  if (q.item !== null) next.set('item', q.item);
  if (q.milli !== 1000) next.set('qty', String(q.milli));
  if (q.unit !== null) next.set('unit', q.unit);
  if (q.at !== null) next.set('at', q.at);
  return next;
}

/** 100000 thousandths of the main unit are 4000 of a Bund of 25: rounded up, because a step counts from its quantity on. */
export function inUnit(milli: number, from: UnitOf, to: UnitOf): number {
  return Math.ceil((milli * from.num * to.den) / (from.den * to.num));
}

/** «1'500», «2.5». */
export function qtyWords(milli: number): string {
  const [whole, part] = milliToQtyInput(milli).split('.');
  return `${quantity(Number(whole))}${part === undefined ? '' : `.${part}`}`;
}

export function nextDay(iso: string, by = 1): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + by);
  return d.toISOString().slice(0, 10);
}
