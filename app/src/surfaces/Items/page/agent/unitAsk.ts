/**
 * FROM A READ SENTENCE TO THE ENGINE'S QUESTION (US-D00.80; the agent of the units page, owner's pick of 24.12.2026). `./unitQuestion.ts`
 * says what a sentence asks; here that becomes one question of the closed list of `item_answer` with what it names. Nothing is worked
 * out here: every figure of the answer is the engine's. A sentence that names a day that does not exist gets a plain line instead.
 */
import type { ReadQuestion, UnitQuestion } from './unitQuestion';

/** The rows that are the answer to the words of the question, where the engine is asked for more; `none`: what is said when it has none of them. */
export interface Only {
  none: 'pack' | 'packs' | 'day' | 'moves' | 'moves_on' | 'kept' | 'kept_orders' | 'kept_series' | null;
  /** Named by the line that nothing was found. */
  on?: string;
  of?: string;
  supplier?: string;
  says?: readonly string[];
  unit?: string;
  size?: number;
}
export type UnitAsk = { id: string; input?: Readonly<Record<string, unknown>>; only?: Only } | { say: 'no_day' };

/** Of a question that names one supplier, one unit or the main unit: its rows alone. */
function only(q: UnitQuestion): Only | null {
  if (q.kind === 'packs') return q.supplier === null ? { none: 'packs' } : { none: 'pack', supplier: q.supplier };
  if (q.kind === 'moves') return q.day === null ? { none: 'moves' } : { none: 'moves_on', on: q.day };
  if (q.kind === 'kept') return { none: q.which === 'both' ? 'kept' : `kept_${q.which}`, ...(q.units[0] === undefined ? {} : { of: q.units[0].unit }) };
  if (q.kind === 'main') return { none: null, says: ['main_unit'] };
  if (q.kind !== 'when') return null;
  const now = ['holds', 'holds_since'];
  const says = q.size !== null ? [...now, 'holds_from'] : q.since ? now : ['holds_from'];
  return { none: 'day', says, unit: q.unit.unit, ...(q.size === null ? {} : { size: q.size }) };
}
type Said = { say: string; values?: unknown };
export const isIn = (o: Only, { say, values }: Said): boolean => {
  const v = (values ?? {}) as { supplier?: string; unit?: string; size?: { num: number; den: number } };
  return (
    say !== 'nothing_found' &&
    (o.supplier === undefined || v.supplier === o.supplier) &&
    (o.says === undefined || o.says.includes(say)) &&
    (o.unit === undefined || v.unit === o.unit) &&
    (o.size === undefined || (v.size !== undefined && Math.abs(v.size.num / v.size.den - o.size) < 1e-9))
  );
};

const one = <T>(list: readonly T[]): T | undefined => (list.length === 1 ? list[0] : undefined);
/** Left out where it is not said, so the engine takes its own (the main unit, today, one). */
const given = (input: Record<string, unknown>): Readonly<Record<string, unknown>> | undefined => {
  const said = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined && v !== null));
  return Object.keys(said).length === 0 ? undefined : said;
};
const milli = (count: number): number | undefined => (count === 1 ? undefined : Math.round(count * 1000));
const dayOf = (q: { day: string; dated: boolean }): string | undefined => (q.dated ? q.day : undefined);

function engine(q: UnitQuestion): { id: string; input?: Readonly<Record<string, unknown>> } {
  const ask = (id: string, input: Record<string, unknown> = {}) => {
    const said = given(input);
    return said === undefined ? { id } : { id, input: said };
  };
  switch (q.kind) {
    case 'main':
    case 'when':
      // The sizes with the day each counts from: the main unit, and since when or from when a unit holds what.
      return ask('unit_sizes');
    case 'codes':
      return ask('unit_codes', { unit: one(q.units)?.unit });
    case 'stock':
      return ask('unit_stock', { unit: one(q.units)?.unit });
    case 'packs':
      return ask('unit_packs', { unit: one(q.units)?.unit, on: dayOf(q) });
    case 'kept':
      return ask('unit_kept', { unit: one(q.units)?.unit, records: q.which === 'both' ? undefined : q.which });
    case 'price':
      return ask('unit_price', { unit: q.unit?.unit, quantityMilli: milli(q.count), on: dayOf(q) });
    case 'moves':
      return ask('unit_moves', { on: q.day });
    case 'convert':
      return ask('unit_convert', { unit: q.from?.unit, quantityMilli: milli(q.count), toUnit: q.to?.unit, on: dayOf(q) });
    case 'pieces':
      return ask('unit_convert', { unit: q.unit.unit, quantityMilli: milli(q.count), on: dayOf(q) });
    case 'holds':
      return ask('unit_convert', { unit: q.unit.unit, on: dayOf(q) });
  }
}

/** Null: not understood to the last word, so it is the agent's. Two units named where the engine takes one is such a sentence: it would be answered for all of them. */
export function unitAsk(read: ReadQuestion | null): UnitAsk | null {
  if (read === null || read.at === 'unknown') return null;
  if (read.at === 'question' && 'units' in read.question && read.question.units.length > 1) return null;
  if (read.at === 'question' && 'count' in read.question && !Number.isInteger(Math.round(read.question.count * 1e6) / 1000)) return null;
  if (read.at === 'no_day') return { say: 'no_day' };
  const own = only(read.question);
  return own === null ? engine(read.question) : { ...engine(read.question), only: own };
}
