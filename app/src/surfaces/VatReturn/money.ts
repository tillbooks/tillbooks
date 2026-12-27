/**
 * The figures of the MWST-Abrechnung. The unit is the book's, read from the company profile; null is «not known», and
 * then a figure stands without one: no unit is better than a wrong one on a tax form.
 */
import { formatMoney } from '../../i18n';

export type Unit = string | null;

/** The figure alone, where a head or the panel already names the unit. */
export function figure(minor: number): string {
  return formatMoney(minor, '').trimStart();
}

export function money(minor: number, unit: Unit): string {
  return unit === null ? figure(minor) : formatMoney(minor, unit);
}
