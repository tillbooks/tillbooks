/**
 * A47: a supplier's credit note on an Anzahlungsrechnung. It takes back what that invoice booked: always the prepayment
 * account, its codes, its input VAT as booked and its rate. `vendorCredit.ts` drafts, books and voids it like every credit
 * note; here is what such a one may hold and what it takes from each leg of the Anzahlung.
 * The rules and their cases: docs/planning/design/supplier-prepayment-paper.md, §3 and §7.
 */
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import type { LineInput } from '../ledger/postEntry.js';
import { getSetting } from '../settings/settings.js';
import { computeLineTax, STATED_TAX_CAP_MINOR } from '../vat/applyVat.js';
import { creditableByCode, storedCreditLines } from './creditFigures.js';
import type { CreditLine, PricedCreditLine } from './creditFigures.js';
import { bookedLegs, inputVatOf, legsLeft, openBaseOfPrepayment, openOf, prepaymentOfBill, readPrepaymentRow } from './prepaymentBooked.js';
import type { BookedLeg, PrepaymentRow } from './prepaymentBooked.js';
import { takeFromLegs } from './prepaymentLegs.js';
import { RELEASE_ANY_USE } from './prepaymentHolds.js';
import { bookDifference, prepaymentHoldsFrom, releaseLines } from './prepaymentPosting.js';
import type { VendorBillRow } from './reads.js';

/** The Anzahlung a credit note on this bill lowers, or null for every other bill. */
export const creditedPrepayment = (ctx: WorkspaceContext, bill: VendorBillRow | null): PrepaymentRow | null => (bill === null ? null : (prepaymentOfBill(ctx, bill.id) ?? null));

interface CodeLeft {
  readonly taxCode: string;
  readonly baseMinor: number;
  readonly taxMinor: number;
  /** The day its VAT was priced on, or null where none was claimed. */
  readonly supplyDate: string | null;
}

const sum = (values: readonly number[]): number => values.reduce((n, v) => n + v, 0);

/** Whether the invoice claimed its input VAT when it was booked. Without it, its codes only name what the paper printed. */
const claimed = (ctx: WorkspaceContext, row: PrepaymentRow): boolean => bookedLegs(ctx, row).some((l) => l.taxCode !== null);

/** The credit notes still in draft on the invoice, beside the one looked at: what they mean to take is spoken for. */
function draftedOn(ctx: WorkspaceContext, billId: string, exceptCreditId: string): { taxCode: string; baseMinor: number; taxMinor: number }[] {
  const drafts = ctx.store.db
    .prepare("SELECT id, tax_code, net_minor, tax_amount_minor FROM vendor_credit WHERE workspace_id = ? AND corrects_bill_id = ? AND status = 'draft' AND id <> ?")
    .all(ctx.workspaceId, billId, exceptCreditId) as { id: string; tax_code: string | null; net_minor: number; tax_amount_minor: number }[];
  return drafts.flatMap((d) => {
    const lines = storedCreditLines(ctx, d.id);
    return lines.length === 0
      ? [{ taxCode: d.tax_code ?? 'none', baseMinor: d.net_minor, taxMinor: d.tax_amount_minor }]
      : lines.map((l) => ({ taxCode: l.taxCode, baseMinor: l.netMinor, taxMinor: l.taxMinor }));
  });
}

/** What a credit note may still take: per code, and in all. */
function leftFor(ctx: WorkspaceContext, row: PrepaymentRow, bill: VendorBillRow, exceptCreditId: string): { codes: CodeLeft[]; openMinor: number } {
  const drafts = draftedOn(ctx, bill.id, exceptCreditId);
  const openMinor = openOf(ctx, row) - sum(drafts.map((d) => d.baseMinor + d.taxMinor));
  const codes = claimed(ctx, row)
    ? legsLeft(ctx, row).map((l) => {
        const taxCode = l.taxCode ?? 'none';
        const mine = drafts.filter((d) => d.taxCode === taxCode);
        return { taxCode, baseMinor: l.baseMinor - sum(mine.map((d) => d.baseMinor)), taxMinor: l.taxMinor - sum(mine.map((d) => d.taxMinor)), supplyDate: l.supplyDate };
      })
    : [...creditableByCode(ctx, bill, exceptCreditId)].map(([taxCode, f]) => ({ taxCode, baseMinor: f.netMinor, taxMinor: f.taxMinor, supplyDate: null }));
  return { codes: codes.filter((c) => c.baseMinor + c.taxMinor > 0), openMinor: Math.max(0, openMinor) };
}

/** One amount without lines: on the code it names, on the only one there is, or on all of them when it takes all that is left. */
export function amountOnPrepayment(ctx: WorkspaceContext, row: PrepaymentRow, bill: VendorBillRow, input: { amountMinor: number; taxCode?: string; statedTaxMinor: number | null }): CreditLine[] | Result {
  const line = (taxCode: string, amountMinor: number): CreditLine => ({ kind: 'normal', text: null, amountMinor, taxCode, accountId: row.prepayment_account_id, costCenterId: null, statedTaxMinor: input.statedTaxMinor });
  const { codes, openMinor } = leftFor(ctx, row, bill, '');
  if (input.taxCode !== undefined) return [line(input.taxCode, input.amountMinor)];
  if (codes.length <= 1) return [line(codes[0]?.taxCode ?? 'none', input.amountMinor)];
  if (input.amountMinor === openMinor && input.statedTaxMinor === null && sum(codes.map((c) => c.baseMinor + c.taxMinor)) === openMinor) return codes.map((c) => line(c.taxCode, c.baseMinor + c.taxMinor));
  return err('needs_tax_code', { field: 'taxCode', reason: 'the Anzahlungsrechnung has several VAT codes: name the code this credit reduces, or send lines', openPerCode: codes });
}

export interface PriceOnPrepaymentInput {
  readonly lines: readonly CreditLine[];
  readonly amountIsGross: boolean;
  readonly excludeCreditId?: string;
  /** The stated VAT was typed by a caller now, so the company's own limit holds (`bills.vat_change_max_rappen`). */
  readonly checkStated: boolean;
}

/**
 * Price a credit note on what the Anzahlung still has, never on a rate: base and input VAT in the relation they were booked
 * in, and all that is left when it takes all. So a rate, a method or a code that changed since does not touch it.
 */
export function priceOnPrepayment(ctx: WorkspaceContext, row: PrepaymentRow, bill: VendorBillRow, input: PriceOnPrepaymentInput): PricedCreditLine[] | Result {
  const { codes, openMinor } = leftFor(ctx, row, bill, input.excludeCreditId ?? '');
  const refuse = (more: Record<string, unknown>): Result =>
    err('over_credit', { vendorBillId: bill.id, supplierPrepaymentId: row.id, availableMinor: openMinor, openPerCode: codes, hint: `more than is left of the Anzahlung: take a use of it back first (${RELEASE_ANY_USE}), or book the rest without correctsBillId`, ...more });
  const out: PricedCreditLine[] = input.lines.map((l) => ({ ...l, netMinor: 0, taxMinor: 0, grossMinor: 0 }));
  for (const taxCode of new Set(input.lines.map((l) => l.taxCode))) {
    const mine = out.filter((l) => l.taxCode === taxCode);
    const signed = (l: CreditLine): number => (l.kind === 'discount' ? -l.amountMinor : l.amountMinor);
    const amount = sum(mine.map(signed));
    const field = `lines[${out.indexOf(mine[0] as PricedCreditLine)}]`;
    if (amount <= 0) return err('invalid_input', { field: 'lines', reason: 'a discount larger than the lines of its code', taxCode });
    const left = codes.find((c) => c.taxCode === taxCode);
    if (left === undefined) return refuse({ field: `${field}.taxCode`, taxCode, reason: 'nothing is left of the Anzahlung on this VAT code' });
    const split = splitOf(left, amount, input.amountIsGross);
    if (split === 'over') return refuse({ field, taxCode, amountMinor: amount });
    if (split === 'too_little') return err('invalid_input', { field, reason: 'too little is left to split it: take all that is open', taxCode, openPerCode: codes });
    const tax = statedTax(ctx, mine, split, left, input);
    if (typeof tax !== 'number') return tax;
    shareTax(mine, tax, signed, amount, input.amountIsGross);
  }
  const grossMinor = sum(out.map((l) => l.grossMinor));
  return grossMinor > openMinor ? refuse({ field: input.lines.length > 1 ? 'lines' : 'amountMinor', amountMinor: grossMinor }) : out;
}

/** The input VAT in an amount taken from what is left on one code. */
function splitOf(left: CodeLeft, amount: number, isGross: boolean): number | 'over' | 'too_little' {
  if (amount > (isGross ? left.baseMinor + left.taxMinor : left.baseMinor)) return 'over';
  if (isGross) {
    const take = takeFromLegs([{ taxCode: left.taxCode, vatAccountId: null, baseMinor: left.baseMinor, taxMinor: left.taxMinor }], amount);
    return take === null ? 'too_little' : (take[0] as { taxMinor: number }).taxMinor;
  }
  return amount === left.baseMinor ? left.taxMinor : Math.min(left.taxMinor, Math.round((left.taxMinor * amount) / left.baseMinor));
}

/** The VAT the paper states wins over the share, within the company's limit and what is left, and never without a base for it. */
function statedTax(ctx: WorkspaceContext, mine: readonly PricedCreditLine[], share: number, left: CodeLeft, input: PriceOnPrepaymentInput): number | Result {
  if (mine.every((l) => l.statedTaxMinor === null)) return share;
  if (mine.some((l) => l.statedTaxMinor === null)) return err('invalid_input', { field: 'taxAmountMinor', reason: 'state it on every line of a VAT code or on none', taxCode: left.taxCode });
  const tax = sum(mine.map((l) => (l.kind === 'discount' ? -1 : 1) * (l.statedTaxMinor as number)));
  const maxMinor = getSetting<number>(ctx, 'bills.vat_change_max_rappen');
  if (input.checkStated && Math.abs(tax - share) > maxMinor) return err('vat_change_too_large', { field: 'taxAmountMinor', statedMinor: tax, computedMinor: share, maxMinor, setting: 'bills.vat_change_max_rappen' });
  const amount = sum(mine.map((l) => (l.kind === 'discount' ? -l.amountMinor : l.amountMinor)));
  const baseMinor = input.amountIsGross ? amount - tax : amount;
  const restBase = left.baseMinor - baseMinor;
  const restTax = left.taxMinor - tax;
  if (tax < 0 || baseMinor <= 0 || restBase < 0 || restTax < 0 || (restBase === 0 && restTax > 0)) {
    return err('over_credit', { field: 'taxAmountMinor', reason: 'more_vat_than_booked', taxCode: left.taxCode, taxAmountMinor: tax, availableTaxMinor: left.taxMinor, availableBaseMinor: left.baseMinor, hint: 'leave taxAmountMinor out, or credit what is left' });
  }
  // What stays must still fit its code, or no later use could be booked: the ledger allows a stated tax one franc beside its rate.
  const supplyDate = left.supplyDate;
  const fits = restBase === 0 || supplyDate === null ? null : computeLineTax(ctx, { amountMinor: restBase, amountIsGross: false, taxCode: left.taxCode, supplyDate });
  if (fits !== null && fits.ok && Math.abs(restTax - (fits.taxMinor as number)) > STATED_TAX_CAP_MINOR && Math.abs(tax - share) > 1) {
    return err('vat_change_too_large', { field: 'taxAmountMinor', reason: 'what stays of the Anzahlung would no longer fit its VAT code', statedMinor: tax, computedMinor: share, maxMinor: STATED_TAX_CAP_MINOR });
  }
  return tax;
}

/** Put the VAT of a code on its lines, by amount, what rounding leaves on the largest. */
function shareTax(mine: PricedCreditLine[], tax: number, signed: (l: CreditLine) => number, amount: number, isGross: boolean): void {
  const stated = mine.every((l) => l.statedTaxMinor !== null);
  const home = mine.reduce((best, l) => (signed(l) > signed(best) ? l : best));
  for (const l of mine) l.taxMinor = stated ? (l.kind === 'discount' ? -1 : 1) * (l.statedTaxMinor as number) : Math.round((tax * signed(l)) / amount);
  home.taxMinor += tax - sum(mine.map((l) => l.taxMinor));
  for (const l of mine) {
    l.netMinor = signed(l) - (isGross ? l.taxMinor : 0);
    l.grossMinor = l.netMinor + l.taxMinor;
  }
}

/** The entry of the credit note: 2000 against the prepayment account and the input VAT, on what was booked there. */
export function creditLinesOnPrepayment(ctx: WorkspaceContext, row: PrepaymentRow, priced: readonly PricedCreditLine[], payable: string): LineInput[] {
  const grossMinor = sum(priced.map((l) => l.grossMinor));
  const debit: LineInput = { account: payable, debit: grossMinor };
  if (!claimed(ctx, row)) return [{ account: row.prepayment_account_id, credit: grossMinor }, debit];
  const takes: BookedLeg[] = bookedLegs(ctx, row).map((leg) => {
    const mine = priced.filter((l) => l.taxCode === (leg.taxCode ?? 'none'));
    return { ...leg, baseMinor: sum(mine.map((l) => l.netMinor)), taxMinor: sum(mine.map((l) => l.taxMinor)) };
  });
  return [...releaseLines(row, takes, 0), debit];
}

/** The day of the credit note: never before the invoice was booked, nor before something it needs was taken back (H1, N2). */
export function creditDayRefusal(ctx: WorkspaceContext, row: PrepaymentRow, amountMinor: number, date: string): Result | null {
  const earliestDate = date < row.prepayment_date ? row.prepayment_date : prepaymentHoldsFrom(ctx, row, amountMinor, date);
  if (earliestDate <= date) return null;
  return err('invalid_input', { field: 'creditDate', reason: date < row.prepayment_date ? 'before the Anzahlungsrechnung was booked' : 'before an earlier use was taken back', supplierPrepaymentId: row.id, earliestDate });
}

/** After the credit note is posted: one that empties a foreign Anzahlung leaves no Rappen of it on the account (O7). */
export function roundCreditedPrepayment(ctx: WorkspaceContext, prepaymentId: string, creditId: string, date: string): void {
  const row = readPrepaymentRow(ctx, prepaymentId) as PrepaymentRow;
  if (openOf(ctx, row) !== 0) return;
  const entryId = bookDifference(ctx, { date, accountId: row.prepayment_account_id, creditMinor: openBaseOfPrepayment(ctx, row), description: 'Rundung Anzahlung' });
  if (entryId === null) return;
  ctx.store.db
    .prepare('INSERT INTO supplier_prepayment_credit_rounding (vendor_credit_id, workspace_id, prepayment_id, entry_id, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(creditId, ctx.workspaceId, row.id, entryId, ctx.clock.now());
}

/** The entry of that last Rappen, for the void of the credit note. */
export function roundingOfCredit(ctx: WorkspaceContext, creditId: string): string | null {
  const row = ctx.store.db.prepare('SELECT entry_id AS id FROM supplier_prepayment_credit_rounding WHERE workspace_id = ? AND vendor_credit_id = ?').get(ctx.workspaceId, creditId) as { id: string } | undefined;
  return row?.id ?? null;
}

/** The input VAT an entry gave back, in its own currency. */
export const vatGivenBack = (ctx: WorkspaceContext, entryId: string): number => -inputVatOf(ctx, [entryId]);
