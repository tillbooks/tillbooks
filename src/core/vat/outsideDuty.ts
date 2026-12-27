/**
 * The refusal of a booking with VAT on a day outside the company's VAT duty: a sale may not show it (MWSTG Art. 27 Abs. 1; who shows it
 * owes it, Abs. 2) and a purchase may not deduct it (Art. 28 Abs. 1). Statutory, so no setting. The invoice names the line; `postEntry`
 * is the gate behind every road. It judges what is booked now: `resolveTax` and the returns read an older booking as it was made.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import { computeLineTax } from './applyVat.js';

/** The code books tax on a sale of that day; a zero-rated, exempt or missing code does not. */
export function showsOutputVat(ctx: WorkspaceContext, taxCode: string | null, day: string): boolean {
  const priced = computeLineTax(ctx, { amountMinor: 10000, amountIsGross: false, taxCode, supplyDate: day });
  return priced.ok && priced.kind === 'output' && (priced.rateBp as number) !== 0;
}

export function vatOutsideDuty(taxCode: string | null, day: string): Err {
  return err('vat_outside_duty', {
    taxCode,
    day,
    hint: "On this day the company is not registered for VAT, so it may neither show nor deduct VAT (MWSTG Art. 27 and 28). Use the code 'none'; on a purchase the VAT of the supplier is then part of the cost, so give the gross amount. For services from abroad, a company that is not registered declares the Bezugsteuer itself, above CHF 10'000 a year (Art. 45). If the supply was made while the company was registered, say its day (supplyDate). If the company is registered on this day, correct the VAT method first.",
  });
}
