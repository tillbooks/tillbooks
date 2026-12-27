/** Units in words, as the table, the line below it and the card beside it say them. */
import type { useT } from '../../../../i18n';
import { unitWord } from '../parts/qty';
import { countIn, decimal, many, sizeOn, sizeText, smaller, type Size, type Unit } from './model';

type T = ReturnType<typeof useT>;
export const qtyIn = (t: T, n: number, unit: string): string => many(n, unitWord(t, unit)).replace(' ', '\u00a0');
export const sizeIn = (t: T, size: Size, unit: string): string => (size.den === 1 ? qtyIn(t, size.num, unit) : `${sizeText(size)}\u00a0${unitWord(t, unit)}`);

/** So much of the main unit in `unit`, with what is left over: «123 Kartons und 6 Stück». */
export function counted(t: T, amount: Size, unit: Unit | null, day: string, stock: string): string {
  if (unit === null) return sizeIn(t, amount, stock);
  const { whole, rest } = countIn(amount, sizeOn(unit, day));
  if (whole === 0) return sizeIn(t, amount, stock);
  const text = qtyIn(t, whole, unit.unit);
  return rest === null ? text : `${text} ${t('itemEinheiten.and')} ${sizeIn(t, rest, stock)}`;
}
/** A unit in the next smaller one on a day; empty for the smallest. */
export function inWords(t: T, units: readonly Unit[], u: Unit, day: string, stock: string): string {
  const size = sizeOn(u, day);
  const small = smaller(units, size, day, u.unit);
  return small === null ? '' : counted(t, size, small, day, stock);
}
/** An amount given as a fraction of a unit, for a field: «≈» before what does not come out even. */
export function about(top: number, bottom: number): string {
  const { text, exact } = decimal(top / bottom);
  return exact ? text : `≈ ${text}`;
}
