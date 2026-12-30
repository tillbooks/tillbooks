/**
 * The refusal of an invoice or a supplier bill with VAT on a day the company bears none: a sale may not show it (MWSTG Art. 27 Abs. 1; who
 * shows it owes it, Abs. 2) and a purchase may not deduct it (Art. 28 Abs. 1). Statutory, so no setting. It judges only what is issued or
 * posted now: a credit note, a reversal and every reader of an older booking take the VAT as it was booked. A pure read, §H-TENANT.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import { computeLineTax } from './applyVat.js';
import { bearsNoVat } from './saldoGenerations.js';

/** A line with its place on the paper, its code and the day of its supply. */
export interface DutyLine {
  position: number;
  taxCode: string | null;
  day: string;
}

/** Every line whose code books VAT on a day without VAT duty, as one refusal; null when there is none. A code without tax passes. */
export function refuseVatOutsideDuty(ctx: WorkspaceContext, lines: readonly DutyLine[], context: Record<string, unknown>, side: 'sale' | 'purchase'): Err | null {
  const undue = lines.filter((l): l is DutyLine & { taxCode: string } => {
    if (l.taxCode === null || l.taxCode === '' || l.taxCode === 'none' || !bearsNoVat(ctx, l.day)) return false;
    const priced = computeLineTax(ctx, { amountMinor: 10000, amountIsGross: false, taxCode: l.taxCode, supplyDate: l.day });
    return priced.ok && (priced.taxMinor as number) !== 0;
  });
  const first = undue[0];
  if (first === undefined) return null;
  return err('vat_outside_duty', {
    ...context,
    taxCode: first.taxCode,
    day: first.day,
    position: first.position,
    positions: undue.map((l) => l.position),
    lines: undue.map((l) => ({ position: l.position, taxCode: l.taxCode, day: l.day })),
    hint:
      side === 'sale'
        ? "The company bears no VAT on the day of this supply, so its invoice may not show any (MWSTG Art. 27). Set the VAT code of these lines to 'none' and state the day of their supply (supplyDate), then issue again. If a service period runs past the day the duty changes, split the line at that day; of an order line, the part split off stays open in the order and must not be billed again. If the company is not liable today either, take the code off the article too, and off the recurring invoice the line comes from. If the company is registered on this day, correct the VAT method first."
        : "The company bears no VAT on the day of this supply, so it deducts none (MWSTG Art. 28) and the VAT of the supplier is part of the cost. Give the gross amount with the VAT code 'none'. If the supply was received while the company was registered, state its day (supplyDate). If the company is not liable today either, take the code off the article, the order or the recurring bill it comes from. If the company is registered on this day, correct the VAT method first.",
  });
}
