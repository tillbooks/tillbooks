/**
 * D341 (bills-credit, A49 US-A49.7): what a supplier credit note is worth, line by line.
 *
 * One credit is one or many lines, each on its account and VAT code; a credit without lines is priced as one. Three
 * rules sit here and nowhere else:
 *
 *  - EACH LINE through A06 (`computeLineTax`), at the date of the supply it corrects.
 *  - A CODE THAT IS CREDITED IN FULL TAKES BACK EXACTLY THE VAT THE BILL BOOKED ON IT, in however many parts. Every part
 *    rounds once and the bill may have taken over the paper's VAT (D340 point 3), so a part never takes more VAT than its
 *    code still has, and never leaves more than the rest of the amount can carry. The figure is the bill's own,
 *    in the currency of the bill. In francs each credit note is a document of its own and rounds once, as every document
 *    does: several notes on one euro bill can stand a Rappen beside its Vorsteuer.
 *  - A CODE NEVER GIVES BACK MORE THAN IT BOOKED on the bill it corrects, neither amount nor Vorsteuer, and a VAT code the
 *    bill does not carry gives back nothing: `over_credit` with the code. A VAT stated on the paper holds up to that.
 *
 * Pure reads: no write, no posting. §H-TENANT on every query.
 */
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { computeLineTax, STATED_TAX_CAP_MINOR } from '../vat/applyVat.js';
import { getSetting } from '../settings/settings.js';
import { isVendorBillTaxKind } from './enums.js';
import { effectiveBillCoding } from './billCorrections.js';
import { storedLines } from './vendorBillLines.js';
import type { VendorBillRow } from './reads.js';

/** One line of a credit note as it is entered or stored. */
export interface CreditLine {
  kind: 'normal' | 'discount';
  text: string | null;
  /** In the credit's currency, gross or net as the credit says; always positive (a discount line subtracts). */
  amountMinor: number;
  taxCode: string;
  accountId: string;
  costCenterId: string | null;
  /** The VAT as the paper states it, or as the bill booked it on a line credited as it stands. */
  statedTaxMinor: number | null;
}

/** A priced line. The figures are signed: a discount line is negative. */
export interface PricedCreditLine extends CreditLine {
  netMinor: number;
  taxMinor: number;
  grossMinor: number;
}

interface CodeFigures {
  netMinor: number;
  taxMinor: number;
  grossMinor: number;
}

const add = (into: Map<string, CodeFigures>, code: string, f: CodeFigures, sign = 1): void => {
  const have = into.get(code) ?? { netMinor: 0, taxMinor: 0, grossMinor: 0 };
  into.set(code, { netMinor: have.netMinor + sign * f.netMinor, taxMinor: have.taxMinor + sign * f.taxMinor, grossMinor: have.grossMinor + sign * f.grossMinor });
};

/**
 * What is left of each VAT code of a bill after its other live credits and its Skonto. A Skonto on a bill of several codes
 * stores its VAT as one sum, so which code it lowered is not in the row: such a bill takes a Skonto or a credit, never both
 * (`skonto_on_several_codes` in `vendorCredit.ts`, `credit_on_several_codes` in `payment.ts`), and this is not asked.
 */
export function creditableByCode(ctx: WorkspaceContext, bill: VendorBillRow, excludeCreditId?: string): Map<string, CodeFigures> {
  const left = new Map<string, CodeFigures>();
  const coding = effectiveBillCoding(ctx, bill);
  const mixed = coding.taxCode === 'mixed';
  if (mixed) for (const l of storedLines(ctx, bill.id)) add(left, l.tax_code, { netMinor: l.net_minor, taxMinor: l.tax_minor, grossMinor: l.gross_minor });
  else add(left, coding.taxCode ?? 'none', { netMinor: coding.netMinor, taxMinor: coding.taxAmountMinor, grossMinor: bill.gross_minor });

  const credits = ctx.store.db
    .prepare("SELECT id, tax_code, net_minor, tax_amount_minor, gross_minor FROM vendor_credit WHERE workspace_id = ? AND corrects_bill_id = ? AND status IN ('draft', 'posted') AND id <> ?")
    .all(ctx.workspaceId, bill.id, excludeCreditId ?? '') as { id: string; tax_code: string | null; net_minor: number; tax_amount_minor: number; gross_minor: number }[];
  for (const c of credits) {
    const lines = storedCreditLines(ctx, c.id);
    if (lines.length === 0) add(left, c.tax_code ?? 'none', { netMinor: c.net_minor, taxMinor: c.tax_amount_minor, grossMinor: c.gross_minor }, -1);
    else for (const l of lines) add(left, l.taxCode, l, -1);
  }
  const skonto = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(a.skonto_minor), 0) AS net, COALESCE(SUM(a.skonto_vat_minor), 0) AS tax
         FROM payment_allocation a JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? AND a.target_kind = 'vendor_bill' AND a.target_id = ? AND p.status = 'posted'`,
    )
    .get(ctx.workspaceId, bill.id) as { net: number; tax: number };
  if (!mixed && (skonto.net !== 0 || skonto.tax !== 0)) {
    add(left, coding.taxCode ?? 'none', { netMinor: skonto.net, taxMinor: skonto.tax, grossMinor: skonto.net + skonto.tax }, -1);
  }
  return left;
}

/** The stored lines of a credit note, in order. Empty for a credit that is its head. §H-TENANT. */
export function storedCreditLines(ctx: WorkspaceContext, creditId: string): PricedCreditLine[] {
  return ctx.store.db
    .prepare(
      `SELECT kind, text, amount_minor AS amountMinor, tax_code AS taxCode, account_id AS accountId, cost_center_id AS costCenterId,
              tax_stated_minor AS statedTaxMinor, net_minor AS netMinor, tax_minor AS taxMinor, gross_minor AS grossMinor
         FROM vendor_credit_line WHERE workspace_id = ? AND vendor_credit_id = ? ORDER BY position`,
    )
    .all(ctx.workspaceId, creditId) as PricedCreditLine[];
}

/**
 * The bill's own lines as a credit that takes all of it back, or null when they do not say it: a bill without lines is
 * its head, and after a move of its cost with several lines the books no longer sit where the lines say.
 */
export function wholeBillAsCredit(ctx: WorkspaceContext, bill: VendorBillRow, accountId: string | null): CreditLine[] | null {
  const lines = storedLines(ctx, bill.id);
  if (lines.length < 2 || effectiveBillCoding(ctx, bill).corrected) return null;
  // Only a deductible Vorsteuer is a figure to take back as booked; under the Saldo method the line is its gross.
  const booked = (l: (typeof lines)[number]): number | null => {
    if (l.tax_code === 'none' || l.tax_minor === 0) return null;
    const now = computeLineTax(ctx, { amountMinor: Math.abs(l.gross_minor), amountIsGross: true, taxCode: l.tax_code, supplyDate: bill.supply_date ?? bill.bill_date });
    return now.ok && now.deductible !== true ? null : Math.abs(l.tax_minor);
  };
  return lines.map((l) => ({
    kind: l.kind === 'discount' ? 'discount' : 'normal',
    text: l.text,
    amountMinor: Math.abs(l.gross_minor),
    taxCode: l.tax_code,
    accountId: accountId ?? l.account_id,
    costCenterId: l.splits_json === null ? l.cost_center_id : null,
    statedTaxMinor: booked(l),
  }));
}

export interface PriceCreditInput {
  lines: readonly CreditLine[];
  amountIsGross: boolean;
  supplyDate: string;
  bill: VendorBillRow | null;
  excludeCreditId?: string;
  /** The stated VAT was typed by a caller now, so the company's own limit holds (`bills.vat_change_max_rappen`). */
  checkStated: boolean;
}

/** Price every line, then let the bill's own figures settle the codes credited in full. */
export function priceCredit(ctx: WorkspaceContext, input: PriceCreditInput): PricedCreditLine[] | Result {
  const several = input.lines.length > 1;
  const at = (i: number, name: string): string => (several ? `lines[${i}].${name}` : name);
  const out: PricedCreditLine[] = [];
  const deductible = new Set<string>();
  for (const [i, line] of input.lines.entries()) {
    const sign = line.kind === 'discount' ? -1 : 1;
    if (line.taxCode === 'none') {
      out.push({ ...line, netMinor: sign * line.amountMinor, taxMinor: 0, grossMinor: sign * line.amountMinor });
      continue;
    }
    const computed = computeLineTax(ctx, {
      amountMinor: line.amountMinor, amountIsGross: input.amountIsGross, taxCode: line.taxCode, supplyDate: input.supplyDate, statedTaxMinor: line.statedTaxMinor,
    });
    if (!computed.ok) return computed;
    if (!isVendorBillTaxKind(computed.kind as string)) {
      return err('needs_input_tax_code', { field: at(i, 'taxCode'), taxCode: line.taxCode, kind: computed.kind, hint: 'a supplier credit corrects an input-side code (Vorsteuer) or none' });
    }
    if (computed.kind !== 'input') {
      return err('unsupported', { field: at(i, 'taxCode'), reason: 'credit_on_this_tax_code_not_modelled', taxCode: line.taxCode, hint: 'Bezugsteuer and Einfuhrsteuer correct across more than one leg' });
    }
    const changedFrom = computed.computedTaxMinor as number | undefined;
    const maxMinor = input.checkStated ? getSetting<number>(ctx, 'bills.vat_change_max_rappen') : STATED_TAX_CAP_MINOR;
    if (changedFrom !== undefined && Math.abs((computed.taxMinor as number) - changedFrom) > maxMinor) {
      return err('vat_change_too_large', { field: at(i, 'taxAmountMinor'), statedMinor: computed.taxMinor, computedMinor: changedFrom, maxMinor, setting: 'bills.vat_change_max_rappen' });
    }
    if (computed.deductible === true) deductible.add(line.taxCode);
    out.push({ ...line, netMinor: sign * (computed.netMinor as number), taxMinor: sign * (computed.taxMinor as number), grossMinor: sign * (computed.grossMinor as number) });
  }
  const totals = new Map<string, CodeFigures>();
  for (const l of out) add(totals, l.taxCode, l);
  // A discount reduces the lines of its own code, as on a bill: below zero the credit would raise the Vorsteuer.
  for (const [code, t] of totals) if (t.netMinor < 0) return err('invalid_input', { field: 'lines', reason: 'a discount larger than the lines of its code', taxCode: code });
  if (input.bill === null) return out;
  const left = creditableByCode(ctx, input.bill, input.excludeCreditId);
  for (const [code, before] of totals) {
    const rest = left.get(code);
    // Without VAT on it, an amount on another code gives back no Vorsteuer; the total is capped by the caller.
    if (rest === undefined && before.taxMinor === 0) continue;
    const mine = out.filter((l) => l.taxCode === code);
    const sum = (pick: (l: PricedCreditLine) => number): number => mine.reduce((n, l) => n + pick(l), 0);
    // A VAT somebody read off the credit note stays what the paper says.
    if (rest !== undefined && deductible.has(code) && mine.every((l) => l.statedTaxMinor === null)) {
      const after = input.amountIsGross ? rest.grossMinor - before.grossMinor : rest.netMinor - before.netMinor;
      const target = Math.min(Math.max(before.taxMinor, rest.taxMinor - Math.floor(after / 2)), rest.taxMinor);
      const home = mine.reduce((best, l) => (l.taxMinor > best.taxMinor ? l : best));
      // A line needs a net to carry its VAT: the last Rappen of a bill never becomes VAT alone.
      const diff = Math.min(target - before.taxMinor, input.amountIsGross ? home.netMinor - 1 : STATED_TAX_CAP_MINOR);
      if (after >= 0 && diff !== 0 && Math.abs(diff) <= STATED_TAX_CAP_MINOR && home.taxMinor + diff >= 0) {
        home.taxMinor += diff;
        if (input.amountIsGross) home.netMinor -= diff;
        else home.grossMinor += diff;
      }
    }
    const taxMinor = sum((l) => l.taxMinor);
    if (rest !== undefined && deductible.has(code) && taxMinor > rest.taxMinor && sum((l) => l.grossMinor) <= rest.grossMinor) {
      return err('over_credit', {
        field: at(out.indexOf(mine[0] as PricedCreditLine), 'taxAmountMinor'),
        reason: 'more_vat_than_booked',
        vendorBillId: input.bill.id,
        taxCode: code,
        taxAmountMinor: taxMinor,
        availableTaxMinor: Math.max(0, rest.taxMinor),
        hint: 'more Vorsteuer than the corrected bill still carries on this VAT code: leave taxAmountMinor out, or state at most availableTaxMinor',
      });
    }
    if (rest === undefined || sum((l) => l.grossMinor) > rest.grossMinor) {
      return err('over_credit', {
        field: several ? 'lines' : 'amountMinor',
        vendorBillId: input.bill.id,
        taxCode: code,
        amountMinor: sum((l) => l.grossMinor),
        availableMinor: Math.max(0, rest?.grossMinor ?? 0),
        hint: 'more than the corrected bill still carries on this VAT code: put the rest on the code it was billed with, or book it without correctsBillId',
      });
    }
  }
  return out;
}
