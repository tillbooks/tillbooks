import { ITEM_UNITS } from '../../model';
import { plainNumber } from '../../../../lib/plainNumber';

/** The word of a unit code (`piece` is «Stück»); a unit the company named itself is its own word. */
export function unitWord(t: (key: string) => string, unit: string): string {
  return (ITEM_UNITS as readonly string[]).includes(unit) ? t(`item.unit.${unit}`) : unit;
}

/** A quantity as the item page writes it: 1'200, and below zero with a real minus sign. `signed` puts the plus as well. */
export function qtyText(n: number, signed = false): string {
  return `${n < 0 ? '\u2212' : signed && n > 0 ? '+' : ''}${plainNumber(Math.abs(n))}`;
}

/** The same with its unit. */
export const qtyWith = (n: number, unit: string, signed = false): string => (unit === '' ? qtyText(n, signed) : `${qtyText(n, signed)} ${unit}`);
