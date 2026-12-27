/**
 * W9, W23 (A13, A14, G21): what an invoice TAKEN OVER from another program says about its own VAT. A LEAF: the credit note and
 * the write-off both read it, and it imports neither.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { computeLineTax } from '../vat/applyVat.js';
import { vatRatesOn } from '../vat/rateEras.js';

/** Another program's rounding may differ from TILL's by this much on the whole invoice, in Rappen. */
export const ROUNDING_MAX = 5;

export interface TakenOverInvoice {
  id: string;
  number: string | null;
  origin: string;
  currency: string;
  issue_date: string | null;
  tax_minor: number;
}

/** A line of the invoice with the day its supply counts for (`pinnedSupplyDate`). */
export interface TakenOverLine {
  position: number;
  netMinor: number;
  taxCode: string | null;
  supplyDate: string | null;
}

/** One rate class of the invoice: what its lines and its stored VAT say, in place of the stamps of a posting. */
export interface TakenOverClass {
  key: string;
  taxMinor: number;
  taxCode: string;
  supplyDate: string;
  position: number;
}

export const isTakenOver = (invoice: { origin: string }): boolean => invoice.origin === 'migrated';

export const refusal = (invoice: TakenOverInvoice, reason: string, more: Record<string, unknown> = {}): Result =>
  err('invoice_not_creditable', { fromInvoiceId: invoice.id, reason, takenOver: true, ...more });

/**
 * The way that is left when TILL cannot credit it. It moves no VAT on purpose: a tax code on the booking would put today's
 * tax into the return, which is the very figure that was refused.
 */
const HAND = 'a full credit of an unpaid invoice can be booked by hand: cancel the invoice taken over (transition_document to cancelled, it posts nothing) and post debit revenue, credit 1100 with its amount, without a tax code.';
const HAND_LIMIT = 'For a part, or once a payment stands on it, TILL has no other way yet';
export const BY_HAND = `${HAND} That moves no VAT and no return of TILL shows any: correct the VAT with the ESTV the way it was reported. ${HAND_LIMIT}`;
export const BY_HAND_IST = `${HAND} Under received consideration the VAT of an unpaid invoice is not reported yet, so there is none to give back (if it was reported before TILL, correct it with the ESTV). ${HAND_LIMIT}`;

export const codeOf = (line: TakenOverLine): string | null => (line.taxCode === null || line.taxCode === '' || line.taxCode === 'none' ? null : line.taxCode);

/**
 * The VAT of the invoice per rate class. The stored VAT is what the old program declared; its lines say at which rate. A
 * difference is the old program's rounding only while it is small, there is one rate, every line has its code, and no other
 * rate in force would explain it better. Anything else is `vat_not_clear`, with both figures.
 */
export function takenOverClasses(ctx: WorkspaceContext, invoice: TakenOverInvoice, lines: readonly TakenOverLine[]): { classes: TakenOverClass[] } | { refusal: Result } {
  const classes = new Map<string, TakenOverClass & { netMinor: number; largest: number; rateBp: number }>();
  for (const line of lines) {
    const code = codeOf(line);
    if (code === null) continue;
    const computed = computeLineTax(ctx, { amountMinor: line.netMinor, amountIsGross: false, taxCode: code, supplyDate: line.supplyDate });
    if (!computed.ok) return { refusal: refusal(invoice, 'vat_not_clear', { position: line.position, cause: computed.error, hint: BY_HAND }) };
    const rateBp = computed.rateBp as number;
    if (!['output', 'zero', 'exempt', 'none'].includes(computed.kind as string)) return { refusal: refusal(invoice, 'vat_not_clear', { position: line.position, cause: 'not_a_sales_code', taxCode: code, hint: BY_HAND }) };
    if (computed.kind !== 'output' || rateBp <= 0) continue;
    const key = `${String(computed.formLine ?? '')}|${rateBp}`;
    const taxMinor = computed.taxMinor as number;
    const had = classes.get(key);
    if (had === undefined) {
      classes.set(key, { key, taxMinor, taxCode: code, supplyDate: line.supplyDate ?? invoice.issue_date ?? '', position: line.position, netMinor: line.netMinor, largest: line.netMinor, rateBp });
      continue;
    }
    had.taxMinor += taxMinor;
    had.netMinor += line.netMinor;
    if (line.netMinor > had.largest) Object.assign(had, { largest: line.netMinor, position: line.position });
  }
  const all = [...classes.values()];
  const computedVat = all.reduce((n, k) => n + k.taxMinor, 0);
  const diff = invoice.tax_minor - computedVat;
  if (diff !== 0) {
    const [only] = all;
    const unclear = refusal(invoice, 'vat_not_clear', { invoiceVatMinor: invoice.tax_minor, computedVatMinor: computedVat, hint: BY_HAND });
    if (only === undefined || all.length > 1 || lines.some((l) => codeOf(l) === null) || Math.abs(diff) > ROUNDING_MAX) return { refusal: unclear };
    const era = vatRatesOn(only.supplyDate);
    const others = era === null ? [] : [era.normalBp, era.reducedBp, era.accommodationBp].filter((bp) => bp !== only.rateBp);
    if (others.some((bp) => Math.abs(invoice.tax_minor - Math.round((only.netMinor * bp) / 10_000)) <= Math.abs(diff))) return { refusal: unclear };
    only.taxMinor = invoice.tax_minor;
  }
  return { classes: all.map(({ key, taxMinor, taxCode, supplyDate, position }) => ({ key, taxMinor, taxCode, supplyDate, position })) };
}
