/**
 * D241 (an-use-bill-double, an-acq-from-bill, an-acq-auto-draft): the SEAM between the asset register
 * and A17's supplier bills (area 07 Kreditoren owns `vendor_bill` and its posting; this module only
 * READS it). A bill may book its line straight onto an asset account (15xx); its journal entry then
 * already carries the asset's cost. Capitalising an asset from such a bill must link that entry, never
 * post a second one, or the cost account is debited twice (night-status row 1).
 *
 * Every read is workspace-scoped (§H-TENANT): a foreign bill id resolves to undefined.
 */

import type { WorkspaceContext } from '../context.js';
import { setOffCosts } from '../purchase/setOffCosts.js';
import type { SetOffCost } from '../purchase/setOffCosts.js';
import { correctionsOf, effectiveBillCoding } from '../purchase/billCorrections.js';
import { readVendorBillRow } from '../purchase/reads.js';
import type { VendorBillRow } from '../purchase/reads.js';
import { storedLines } from '../purchase/vendorBillLines.js';

/** A cost on the asset account and the input tax the bill claimed for it, both in Rappen. */
interface TaxedCost {
  cost: number;
  tax: number;
}

export interface BillAssetDebit {
  billId: string;
  entryId: string;
  contactId: string;
  billDate: string;
  /** What the bill's entry debited to the account in the book currency (a EUR bill: the booked CHF). */
  debitRappen: number;
  /** What earlier asset acquisitions already adopted from this entry on the same account. */
  adoptedRappen: number;
  /** The same acquisitions one by one, oldest first (`billInputTaxShare` replays them). */
  adoptions: number[];
  /**
   * The bill's lines on THIS account with the Vorsteuer claimed on each, never the bill's whole tax. Their costs sum to
   * `debitRappen`.
   */
  parts: TaxedCost[];
  /**
   * How far a line's booked cost may lie from its part, in Rappen: 0 in the book currency. A foreign bill is converted
   * once on its total and the Rappen fall on its legs (§H-FX), so there each leg on the account may move it by one.
   */
  slackRappen: number;
  status: string;
}

/** `numerator * factor / denominator` rounded half away from zero, exact in BigInt. */
function mulDiv(value: number, factor: number, denominator: number): number {
  const product = BigInt(value) * BigInt(factor);
  const d = BigInt(denominator);
  const abs = product < 0n ? -product : product;
  const q = (abs * 2n + d) / (d * 2n);
  return Number(product < 0n ? -q : q);
}

/** Split `total` by `weights` (positive sum), rounding the running sum, so the parts hold the total exactly. */
function split(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((n, w) => n + w, 0);
  let running = 0;
  let given = 0;
  return weights.map((w) => {
    running += w;
    const upTo = mulDiv(total, running, sum);
    const part = upTo - given;
    given = upTo;
    return part;
  });
}

/**
 * The bill's lines on `accountId`, each with its cost and the input tax claimed for it, in the book currency.
 *
 * Read from the LINES, never from the journal legs: `cost`, what the bill booked on the account, splits over the lines
 * by the net each one states. In the book currency that is the line's own figure; on a foreign bill it is within
 * `slackRappen` of what the line booked. How a line was spread over cost centres or projects does not enter.
 * The tax is what the bill claims in the book currency NOW (`base_tax_minor`, or the latest VAT correction's), so a
 * Saldo book claims nothing. It splits over the lines by the tax each line carries, so a line without MWST takes none.
 * After a VAT correction every line has the one new code and the tax a line was typed with is history (0 on a bill that had
 * no MWST before): there it splits by the net, as the correction booked it.
 * A bill with a head tax only is one line. What is no cost of its own joins the lines it belongs to:
 *  - a discount reduces the lines of its own code. When it takes all of them or more (or there are none), they are gone
 *    and the rest of it reduces the other lines, their cost by cost and their tax by tax;
 *  - an Einfuhrsteuer line, which books on 1170, adds its tax to the lines without MWST (every line, when all bear some).
 */
function taxedCosts(ctx: WorkspaceContext, bill: VendorBillRow, accountId: string, cost: number): TaxedCost[] {
  const coding = effectiveBillCoding(ctx, bill);
  const claimed = Math.max(0, coding.baseTaxMinor ?? coding.taxAmountMinor);
  const lines = storedLines(ctx, bill.id);
  if (claimed === 0 || lines.length <= 1) return [{ cost, tax: claimed }];
  const recoded = correctionsOf(ctx, bill.id).some((c) => c.kind === 'vat');
  const weights = lines.map((l) => (recoded ? l.net_minor : l.tax_minor));
  if (weights.reduce((n, w) => n + w, 0) <= 0) return [{ cost, tax: 0 }];
  const taxes = split(claimed, weights);
  const own = lines.map((line, i) => ({ line, tax: taxes[i] as number })).filter(({ line }) => line.account_id === accountId);
  const ownTax = Math.max(0, own.reduce((n, o) => n + o.tax, 0));
  const booked = own.filter(({ line }) => line.net_minor !== 0);
  if (booked.reduce((n, { line }) => n + line.net_minor, 0) <= 0) return [{ cost, tax: ownTax }];
  const costs = split(cost, booked.map(({ line }) => line.net_minor));
  const entries = booked.map(({ line, tax }, i) => ({ code: line.tax_code, untaxed: !recoded && line.tax_minor === 0, discount: line.kind === 'discount', cost: costs[i] as number, tax }));
  let parts = entries.filter((e) => !e.discount);
  const total = (of: readonly TaxedCost[], key: 'cost' | 'tax'): number => of.reduce((n, p) => n + p[key], 0);
  const add = (targets: readonly TaxedCost[], key: 'cost' | 'tax', amount: number, by: 'cost' | 'tax'): void => {
    const shares = split(amount, targets.map((p) => p[total(targets, by) > 0 ? by : 'cost']));
    targets.forEach((p, i) => { p[key] += shares[i] as number; });
  };
  const over: TaxedCost = { cost: 0, tax: 0 };
  for (const code of new Set(entries.map((e) => e.code))) {
    const ofCode = entries.filter((e) => e.code === code);
    const goods = ofCode.filter((e) => !e.discount);
    const discounts = ofCode.filter((e) => e.discount);
    if (total(ofCode, 'cost') > 0) {
      add(goods, 'tax', total(discounts, 'tax'), 'tax');
      add(goods, 'cost', total(discounts, 'cost'), 'cost');
    } else {
      parts = parts.filter((p) => p.code !== code);
      over.cost += total(ofCode, 'cost');
      over.tax += total(ofCode, 'tax');
    }
  }
  add(parts, 'tax', over.tax, 'tax');
  add(parts, 'cost', over.cost, 'cost');
  const imported = own.reduce((n, { line, tax }) => n + (line.net_minor === 0 ? tax : 0), 0);
  const untaxed = parts.filter((p) => p.untaxed);
  add(total(untaxed, 'cost') > 0 ? untaxed : parts, 'tax', imported, 'cost');
  if (parts.some((p) => p.cost <= 0 || p.tax < 0)) return [{ cost, tax: ownTax }];
  return parts.map((p) => ({ cost: p.cost, tax: p.tax }));
}

/**
 * The input tax an asset of `amount` Rappen takes from the bill (an-acq-vat): the tax of the line of that cost, else a
 * share by cost of what is left on the account. Several lines of that cost are alike when they bear the same tax (to the
 * rounding Rappen), and the nearest is taken; otherwise the amount does not say which is meant, so they share.
 * Earlier adoptions (and `drafted`, the costs of draft assets on the same bill) are taken out first, so the shares of a
 * fully capitalised account sum to its tax.
 */
export function billInputTaxShare(debit: BillAssetDebit, amount: number, drafted: readonly number[] = []): number {
  const lines = [...debit.parts];
  let cost = lines.reduce((n, p) => n + p.cost, 0);
  let tax = lines.reduce((n, p) => n + p.tax, 0);
  const take = (wanted: number): number => {
    let share: number;
    const off = (p: TaxedCost): number => Math.abs(p.cost - wanted);
    const same = lines.filter((p) => off(p) <= debit.slackRappen).sort((x, y) => off(x) - off(y));
    const line = same[0];
    if (wanted >= cost) {
      share = tax;
    } else if (line !== undefined && same.every((p) => Math.abs(p.tax - line.tax) <= 1)) {
      lines.splice(lines.indexOf(line), 1);
      // Shares taken before may have used some of this line's tax; the account never gives more than it has.
      share = Math.min(line.tax, tax);
    } else {
      share = mulDiv(tax, wanted, cost);
    }
    cost = Math.max(0, cost - wanted);
    tax -= share;
    return share;
  };
  for (const taken of [...debit.adoptions, ...drafted]) take(taken);
  return take(amount);
}

/**
 * A47: what a bill does not show is a cost of its own, with the input tax of its Anzahlung. A kept input tax and a
 * difference change the largest cost.
 */
function withSetOffs(parts: readonly TaxedCost[], setOffs: readonly SetOffCost[]): TaxedCost[] {
  const out = parts.map((p) => ({ cost: p.cost, tax: p.tax }));
  for (const c of setOffs) {
    const tax = c.grossBaseMinor - c.netBaseMinor;
    const largest = out.reduce((best, p) => (p.cost > best.cost ? p : best), out[0] as { cost: number; tax: number });
    if (c.notShown.length > 0) out.push({ cost: c.netBaseMinor, tax });
    else {
      largest.cost += c.netBaseMinor;
      largest.tax += tax;
    }
  }
  return out;
}

/** Is this id a vendor bill of the workspace? */
export function isVendorBill(ctx: WorkspaceContext, id: string): boolean {
  return ctx.store.db.prepare('SELECT 1 FROM vendor_bill WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) !== undefined;
}

/**
 * The bill's debit on `accountId`, or undefined when the bill is unknown, unposted, voided, or never
 * touched that account. `adoptedRappen` counts the acquisitions that already link the bill's entry.
 */
export function billAssetDebit(ctx: WorkspaceContext, billId: string, accountId: string): BillAssetDebit | undefined {
  const bill = readVendorBillRow(ctx, billId);
  if (bill === undefined || bill.entry_id === null || bill.reversal_entry_id !== null) return undefined;
  const legs = ctx.store.db
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(base_debit_minor - base_credit_minor), 0) AS net
         FROM journal_line WHERE entry_id = ? AND account_id = ?`,
    )
    .get(bill.entry_id, accountId) as { n: number; net: number };
  // A47: what set-offs of Anzahlungen booked on this account for the bill belongs to its cost.
  const setOffs = setOffCosts(ctx, { billId: bill.id }).filter((c) => c.accountId === accountId);
  const debitRappen = legs.net + setOffs.reduce((n, c) => n + c.netBaseMinor, 0);
  if (legs.net <= 0 || debitRappen <= 0) return undefined;
  const adoptions = (ctx.store.db
    .prepare(
      `SELECT t.delta_cost_rappen AS cost FROM asset_transaction t
         JOIN asset a ON a.id = t.asset_id AND a.workspace_id = t.workspace_id
        WHERE t.workspace_id = ? AND t.journal_entry_id = ? AND t.type IN ('acquisition', 'additional_capitalisation')
          AND a.gl_asset_account_id = ?
          AND NOT EXISTS (SELECT 1 FROM asset_transaction r WHERE r.workspace_id = t.workspace_id
                           AND r.source_document_type = 'asset_transaction' AND r.source_document_id = t.id)
        ORDER BY t.rowid`,
    )
    .all(ctx.workspaceId, bill.entry_id, accountId) as { cost: number }[]).map((r) => r.cost);
  return {
    billId: bill.id,
    entryId: bill.entry_id,
    contactId: bill.contact_id,
    billDate: bill.bill_date,
    debitRappen,
    adoptedRappen: adoptions.reduce((n, c) => n + c, 0),
    adoptions,
    parts: withSetOffs(taxedCosts(ctx, bill, accountId, legs.net), setOffs),
    slackRappen: bill.fx_rate === null ? 0 : legs.n + 1,
    status: bill.status,
  };
}

export interface BillCandidate {
  billId: string;
  entryId: string;
  billDate: string;
  contactId: string;
  accountId: string;
  accountNumber: string;
  openRappen: number;
  /** The input tax that goes with the open amount. */
  inputTaxRappen: number;
}

/**
 * an-acq-auto-draft: posted bill lines on an asset account that no asset has taken up yet. An asset
 * account is one some asset category names as its cost account.
 */
export function billCandidates(ctx: WorkspaceContext): BillCandidate[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT b.id AS bill_id, b.entry_id, b.bill_date, b.contact_id, jl.account_id, acc.number AS account_number,
              SUM(jl.base_debit_minor) - SUM(jl.base_credit_minor) AS net
         FROM vendor_bill b
         JOIN journal_line jl ON jl.entry_id = b.entry_id
         JOIN account acc ON acc.id = jl.account_id AND acc.workspace_id = b.workspace_id
        WHERE b.workspace_id = ? AND b.entry_id IS NOT NULL AND b.reversal_entry_id IS NULL
          AND jl.account_id IN (SELECT gl_asset_account_id FROM asset_category WHERE workspace_id = b.workspace_id)
        GROUP BY b.id, jl.account_id
        HAVING net > 0
        ORDER BY b.bill_date, b.id`,
    )
    .all(ctx.workspaceId) as {
    bill_id: string; entry_id: string; bill_date: string; contact_id: string; account_id: string; account_number: string; net: number;
  }[];
  const out: BillCandidate[] = [];
  for (const r of rows) {
    const d = billAssetDebit(ctx, r.bill_id, r.account_id);
    if (d === undefined) continue;
    const open = d.debitRappen - d.adoptedRappen;
    // A draft asset already pointing at this bill counts as taken up, so a second sweep drafts nothing.
    const drafted = (ctx.store.db
      .prepare(
        `SELECT acquisition_cost_rappen AS cost FROM asset WHERE workspace_id = ? AND status = 'draft'
           AND purchase_document_type = 'vendor_bill' AND purchase_document_id = ? AND gl_asset_account_id = ? ORDER BY rowid`,
      )
      .all(ctx.workspaceId, r.bill_id, r.account_id) as { cost: number }[]).map((a) => a.cost);
    const free = open - drafted.reduce((n, c) => n + c, 0);
    if (free <= 0) continue;
    out.push({
      billId: r.bill_id,
      entryId: r.entry_id,
      billDate: r.bill_date,
      contactId: r.contact_id,
      accountId: r.account_id,
      accountNumber: r.account_number,
      openRappen: free,
      inputTaxRappen: billInputTaxShare(d, free, drafted),
    });
  }
  return out;
}
