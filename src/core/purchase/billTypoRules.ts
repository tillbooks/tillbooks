/**
 * D340 (bills-typo): the pure rule behind `bills.typo_check`, shared by the engine (`billTypos.ts`) and the Studio's
 * bill form. No store, no clock, no Node import: a browser runs it as it is.
 */
import { parseRate } from '../fx/rateMath.js';

export interface UnusualValue {
  /** The input field the value stands in. */
  field: 'billDate' | 'dueDate' | 'supplyDate' | 'receivedDate' | 'fxRate';
  reason: 'in_future' | 'long_ago' | 'before_bill_date' | 'far_from_bill_date' | 'far_from_table_rate';
  value: string;
  /** What it was held against: today, the bill date, or the rate on file. */
  comparedWith: string;
}

export interface UnusualValuesInput {
  billDate: string;
  dueDate: string | null;
  supplyDate: string | null;
  receivedDate: string | null;
  fxRate: string | null;
  /** The rate on file for the bill date, or null when there is none (then the rate is not judged). */
  tableRate: string | null;
  today: string;
  days: number;
  ratePercent: number;
}

const DAY_MS = 86_400_000;

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

export function unusualValuesOf(input: UnusualValuesInput): UnusualValue[] {
  const { billDate, dueDate, supplyDate, receivedDate, today, days } = input;
  const found: UnusualValue[] = [];
  if (billDate > today) found.push({ field: 'billDate', reason: 'in_future', value: billDate, comparedWith: today });
  else if (daysBetween(billDate, today) > days) found.push({ field: 'billDate', reason: 'long_ago', value: billDate, comparedWith: today });

  if (dueDate !== null && dueDate !== '') {
    if (dueDate < billDate) found.push({ field: 'dueDate', reason: 'before_bill_date', value: dueDate, comparedWith: billDate });
    else if (daysBetween(billDate, dueDate) > days) found.push({ field: 'dueDate', reason: 'far_from_bill_date', value: dueDate, comparedWith: billDate });
  }
  if (supplyDate !== null && supplyDate !== '' && Math.abs(daysBetween(billDate, supplyDate)) > days) {
    found.push({ field: 'supplyDate', reason: 'far_from_bill_date', value: supplyDate, comparedWith: billDate });
  }
  if (receivedDate !== null && receivedDate !== '' && receivedDate > today) {
    found.push({ field: 'receivedDate', reason: 'in_future', value: receivedDate, comparedWith: today });
  }
  if (input.fxRate !== null && input.tableRate !== null) {
    const typed = parseRate(input.fxRate);
    const onFile = parseRate(input.tableRate);
    if (typed !== null && onFile !== null) {
      const off = typed > onFile ? typed - onFile : onFile - typed;
      // Whole numbers throughout: off / onFile > percent / 100.
      if (off * 100n > onFile * BigInt(input.ratePercent)) {
        found.push({ field: 'fxRate', reason: 'far_from_table_rate', value: input.fxRate, comparedWith: input.tableRate });
      }
    }
  }
  return found;
}
