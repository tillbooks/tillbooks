/**
 * A47: what stands in the books of an Anzahlung and of the bill it meets, read back and never computed again: the legs of
 * the Anzahlung, what is left of them, what was paid of its invoice, and the input VAT a bill still has claimed. Reads only.
 * The rules and their cases: docs/planning/design/supplier-prepayment-paper.md, §3 and §7.
 */
import type { WorkspaceContext } from '../context.js';
import { ROLE_ACCOUNT_NUMBER } from '../payments/accounts.js';
import { computeLineTax } from '../vat/applyVat.js';
import { correctionEntryIds } from './billCorrections.js';
import { settledOnVendorBill, readVendorBillRow } from './reads.js';
import type { VendorBillRow } from './reads.js';
import { countsOn, creditsOfPrepayment, prepaymentUsedMinor, setOffsOnBill, usesOfPrepayment } from './prepaymentFacts.js';
import { legsAfter } from './prepaymentLegs.js';
import type { PrepaymentLeg } from './prepaymentLegs.js';

export interface PrepaymentRow {
  id: string;
  workspace_id: string;
  contact_id: string;
  prepayment_date: string;
  amount_minor: number;
  currency: string;
  fx_rate: string | null;
  base_amount_minor: number | null;
  prepayment_account_id: string;
  /** Null where the Anzahlung came with an invoice, `source_bill_id`. */
  bank_account_id: string | null;
  source_bill_id: string | null;
  purchase_order_id: string | null;
  text: string | null;
  status: 'posted' | 'void';
  entry_id: string;
  reversal_entry_id: string | null;
  void_date: string | null;
  created_by: string;
  created_at: string;
}

export function readPrepaymentRow(ctx: WorkspaceContext, id: unknown): PrepaymentRow | undefined {
  if (typeof id !== 'string' || id === '') return undefined;
  return ctx.store.db.prepare('SELECT * FROM supplier_prepayment WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as PrepaymentRow | undefined;
}

/** The Anzahlung a posted Anzahlungsrechnung wrote, or undefined for any other bill. */
export function prepaymentOfBill(ctx: WorkspaceContext, vendorBillId: string): PrepaymentRow | undefined {
  return ctx.store.db.prepare('SELECT * FROM supplier_prepayment WHERE workspace_id = ? AND source_bill_id = ?').get(ctx.workspaceId, vendorBillId) as PrepaymentRow | undefined;
}

/** What the Anzahlung put on its account in francs. */
export const baseOf = (row: PrepaymentRow): number => row.base_amount_minor ?? row.amount_minor;

export const openOf = (ctx: WorkspaceContext, row: PrepaymentRow): number => (row.status === 'posted' ? row.amount_minor - prepaymentUsedMinor(ctx, row.id) : 0);

export const openBaseOfPrepayment = (ctx: WorkspaceContext, row: PrepaymentRow): number =>
  row.status === 'posted' ? baseOf(row) - prepaymentUsedMinor(ctx, row.id, undefined, 'base') : 0;

const sum = (values: readonly number[]): number => values.reduce((n, v) => n + v, 0);

// --- the legs ----------------------------------------------------------------------------------------------

/** What one entry moved on the prepayment account per VAT code, debit positive, and whether it booked input VAT at all. */
function movedPerCode(ctx: WorkspaceContext, entryId: string, accountId: string): { taxCode: string | null; baseMinor: number; taxMinor: number; supplyDate: string | null }[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.tax_code AS taxCode, SUM(l.debit_minor - l.credit_minor) AS baseMinor, SUM(COALESCE(l.tax_amount_minor, 0)) AS taxMinor, MAX(l.supply_date) AS supplyDate
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND l.entry_id = ? AND l.account_id = ? GROUP BY l.tax_code ORDER BY MIN(l.rowid)`,
    )
    .all(ctx.workspaceId, entryId, accountId) as { taxCode: string | null; baseMinor: number; taxMinor: number; supplyDate: string | null }[];
  // Under the Saldo method the gross stands on the account and its line only names the tax inside it: nothing was claimed.
  if (inputVatOf(ctx, [entryId]) === 0) return [{ taxCode: null, baseMinor: sum(rows.map((r) => r.baseMinor)), taxMinor: 0, supplyDate: null }];
  const plain = rows.filter((r) => r.taxCode === null || r.taxMinor === 0);
  const coded = rows.filter((r) => r.taxCode !== null && r.taxMinor !== 0);
  return plain.length === 0 ? coded : [...coded, { taxCode: null, baseMinor: sum(plain.map((r) => r.baseMinor)), taxMinor: 0, supplyDate: null }];
}

/** What entries moved on the input VAT accounts, debit positive, in their own currency. */
export function inputVatOf(ctx: WorkspaceContext, entryIds: readonly string[]): number {
  if (entryIds.length === 0) return 0;
  return (
    ctx.store.db
      .prepare(
        `SELECT COALESCE(SUM(l.debit_minor - l.credit_minor), 0) AS n
           FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id AND a.workspace_id = e.workspace_id
          WHERE e.workspace_id = ? AND a.number IN (?, ?) AND l.entry_id IN (${entryIds.map(() => '?').join(', ')})`,
      )
      .get(ctx.workspaceId, ROLE_ACCOUNT_NUMBER.inputVat, ROLE_ACCOUNT_NUMBER.inputVatInvestment, ...entryIds) as { n: number }
  ).n;
}

/** A leg with the day its VAT was priced on: what takes it back is priced on the same day. */
export interface BookedLeg extends PrepaymentLeg {
  readonly supplyDate: string | null;
}

/** The legs the posted Anzahlung booked. A transfer, and an invoice whose VAT was not claimed, has one without a code. */
export function bookedLegs(ctx: WorkspaceContext, row: PrepaymentRow): BookedLeg[] {
  if (row.source_bill_id === null) return [{ taxCode: null, vatAccountId: null, baseMinor: row.amount_minor, taxMinor: 0, supplyDate: null }];
  return movedPerCode(ctx, row.entry_id, row.prepayment_account_id).map((m) => {
    const supplyDate = m.supplyDate ?? row.prepayment_date;
    return { taxCode: m.taxCode, vatAccountId: m.taxCode === null ? null : inputVatAccountOf(ctx, m.taxCode, supplyDate), baseMinor: m.baseMinor, taxMinor: m.taxMinor, supplyDate: m.taxCode === null ? null : supplyDate };
  });
}

/** 1171 for a code of Ziffer 405, else 1170: the rule `buildVatLineParts` booked by. */
function inputVatAccountOf(ctx: WorkspaceContext, taxCode: string, supplyDate: string): string {
  const priced = computeLineTax(ctx, { amountMinor: 100, amountIsGross: false, taxCode, supplyDate });
  const number = priced.ok && priced.formLine === '405' ? ROLE_ACCOUNT_NUMBER.inputVatInvestment : ROLE_ACCOUNT_NUMBER.inputVat;
  return (ctx.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, number) as { id: string }).id;
}

/** What is left of each leg after the uses and the credit notes that stand. */
export function legsLeft(ctx: WorkspaceContext, row: PrepaymentRow): BookedLeg[] {
  const legs = bookedLegs(ctx, row);
  const only = legs[0];
  if (legs.length === 1 && only !== undefined && only.taxCode === null) return [{ ...only, baseMinor: openOf(ctx, row) }];
  const standing = usesOfPrepayment(ctx, row.id).filter((u) => u.undoneOn === null).map((u) => u.id);
  const takes = standing.flatMap((id) => legsOfUse(ctx, id));
  const credited = creditsOfPrepayment(ctx, row.id)
    .filter((c) => c.undoneOn === null)
    .flatMap((c) => creditedPerCode(ctx, c.id))
    .map((m) => ({ ...m, vatAccountId: legs.find((l) => l.taxCode === m.taxCode)?.vatAccountId ?? null }));
  const left = legsAfter(legs, [...takes, ...credited]);
  return left.map((l, i) => ({ ...l, supplyDate: (legs[i] as BookedLeg).supplyDate }));
}

/**
 * What a posted credit note took per code, from its own figures, which the posting froze. Never from the journal: a base
 * without a Rappen of VAT stands there without its code.
 */
function creditedPerCode(ctx: WorkspaceContext, creditId: string): { taxCode: string | null; baseMinor: number; taxMinor: number }[] {
  const lines = ctx.store.db
    .prepare('SELECT tax_code AS taxCode, net_minor AS baseMinor, tax_minor AS taxMinor FROM vendor_credit_line WHERE workspace_id = ? AND vendor_credit_id = ? ORDER BY position')
    .all(ctx.workspaceId, creditId) as { taxCode: string | null; baseMinor: number; taxMinor: number }[];
  const head = ctx.store.db.prepare('SELECT tax_code AS taxCode, net_minor AS baseMinor, tax_amount_minor AS taxMinor FROM vendor_credit WHERE workspace_id = ? AND id = ?');
  const taken = lines.length > 0 ? lines : [head.get(ctx.workspaceId, creditId) as (typeof lines)[number]];
  return taken.map((t) => ({ ...t, taxCode: t.taxCode === 'none' ? null : t.taxCode }));
}

/** What one use took from each leg; empty for a use of an Anzahlung without input VAT. */
export function legsOfUse(ctx: WorkspaceContext, useId: string): (PrepaymentLeg & { readonly keptMinor: number })[] {
  return ctx.store.db
    .prepare(
      `SELECT tax_code AS taxCode, vat_account_id AS vatAccountId, base_minor AS baseMinor, tax_minor AS taxMinor, kept_minor AS keptMinor
         FROM supplier_prepayment_leg WHERE workspace_id = ? AND use_id = ? ORDER BY rowid`,
    )
    .all(ctx.workspaceId, useId) as (PrepaymentLeg & { readonly keptMinor: number })[];
}

// --- what is paid, what is free ----------------------------------------------------------------------------

/**
 * What of the Anzahlung is money that left: all of a transfer; of an invoice its payments, the transfers set off against it
 * and credit notes of another purchase, but not a credit note on the invoice itself, which lowers what is open already.
 */
export function paidOf(ctx: WorkspaceContext, row: PrepaymentRow): number {
  if (row.source_bill_id === null) return row.amount_minor;
  return settledOnVendorBill(ctx, row.source_bill_id) - ownCreditMoved(ctx, row.source_bill_id, 'on_it');
}

/** Of the credit notes on a bill: what was set off against that bill itself, or what left to other bills or was paid back. */
function ownCreditMoved(ctx: WorkspaceContext, vendorBillId: string, where: 'on_it' | 'elsewhere'): number {
  const row = ctx.store.db
    .prepare(
      `SELECT (SELECT COALESCE(SUM(a.amount_minor), 0) FROM vendor_credit_application a
                 JOIN vendor_credit c ON c.id = a.credit_id AND c.workspace_id = a.workspace_id
                WHERE a.workspace_id = @ws AND c.corrects_bill_id = @bill AND c.status = 'posted'
                  AND (a.vendor_bill_id = @bill) = @onIt
                  AND NOT EXISTS (SELECT 1 FROM vendor_credit_application_release rel WHERE rel.workspace_id = a.workspace_id AND rel.application_id = a.id)) AS applied,
              (SELECT COALESCE(SUM(r.amount_minor), 0) FROM vendor_credit_refund r
                 JOIN vendor_credit c ON c.id = r.credit_id AND c.workspace_id = r.workspace_id
                WHERE r.workspace_id = @ws AND c.corrects_bill_id = @bill AND c.status = 'posted'
                  AND NOT EXISTS (SELECT 1 FROM journal_entry rev WHERE rev.workspace_id = r.workspace_id AND rev.reverses_entry_id = r.entry_id AND rev.status = 'posted')) AS refunded`,
    )
    .get({ ws: ctx.workspaceId, bill: vendorBillId, onIt: where === 'on_it' ? 1 : 0 }) as { applied: number; refunded: number };
  return where === 'on_it' ? row.applied : row.applied + row.refunded;
}

/** The most a refund or a write-off can take: what is paid and not used, paid back or credited elsewhere, never above what is open. */
export function freeOf(ctx: WorkspaceContext, row: PrepaymentRow): number {
  const open = openOf(ctx, row);
  if (row.source_bill_id === null) return open;
  const used = sum(usesOfPrepayment(ctx, row.id).filter((u) => u.undoneOn === null).map((u) => u.amountMinor));
  return Math.max(0, Math.min(open, paidOf(ctx, row) - used - ownCreditMoved(ctx, row.source_bill_id, 'elsewhere')));
}

/** The refunds and write-offs that stand: what must stay paid when a payment of the invoice is undone (M6). */
export function goneForGood(ctx: WorkspaceContext, row: PrepaymentRow): number {
  return sum(usesOfPrepayment(ctx, row.id).filter((u) => u.undoneOn === null && u.kind !== 'set_off').map((u) => u.amountMinor));
}

// --- the input VAT a bill has claimed ----------------------------------------------------------------------

interface ClaimEvent {
  readonly date: string;
  readonly undoneOn: string | null;
  readonly minor: number;
}

/**
 * Everything that raised or lowered the input VAT of a bill, in its currency: its posting and corrections, the credit notes
 * on it, the VAT of its Skonto, and what set-offs of Anzahlungen gave back. What a set-off gave back beyond the bill's own
 * claim, because a person chose so, does not count: it undid the claim of the Anzahlung, not of the bill.
 */
function claimEvents(ctx: WorkspaceContext, bill: VendorBillRow): ClaimEvent[] {
  const db = ctx.store.db;
  const entry = db.prepare(
    `SELECT e.date, (SELECT rev.date FROM journal_entry rev WHERE rev.workspace_id = e.workspace_id AND rev.reverses_entry_id = e.id AND rev.status = 'posted') AS undoneOn
       FROM journal_entry e WHERE e.workspace_id = ? AND e.id = ?`,
  );
  const credits = db.prepare('SELECT entry_id AS id FROM vendor_credit WHERE workspace_id = ? AND corrects_bill_id = ? AND entry_id IS NOT NULL').all(ctx.workspaceId, bill.id) as { id: string }[];
  const entries = [...(bill.entry_id === null ? [] : [bill.entry_id]), ...correctionEntryIds(ctx, bill.id), ...credits.map((c) => c.id)];
  const booked = entries.map((id) => ({ ...(entry.get(ctx.workspaceId, id) as { date: string; undoneOn: string | null }), minor: inputVatOf(ctx, [id]) }));
  const skonto = db
    .prepare(
      `SELECT p.date, rev.date AS undoneOn, -a.skonto_vat_minor AS minor FROM payment_allocation a
         JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
         LEFT JOIN journal_entry rev ON rev.id = p.reversal_entry_id AND rev.workspace_id = p.workspace_id
        WHERE a.workspace_id = ? AND a.target_kind = 'vendor_bill' AND a.target_id = ? AND a.skonto_vat_minor <> 0`,
    )
    .all(ctx.workspaceId, bill.id) as ClaimEvent[];
  const surplus = db.prepare('SELECT COALESCE(surplus_minor, 0) AS n FROM supplier_prepayment_application WHERE workspace_id = ? AND id = ?');
  const setOffs = setOffsOnBill(ctx, bill.id).map((u) => ({ date: u.date, undoneOn: u.undoneOn, minor: (surplus.get(ctx.workspaceId, u.id) as { n: number }).n - u.taxMinor }));
  return [...booked, ...skonto, ...setOffs].filter((e) => e.minor !== 0);
}

const claimedOn = (events: readonly ClaimEvent[], asOf?: string): number => sum(events.map((e) => e.minor * countsOn(e, asOf)));

/** The input VAT the bill still has claimed, in its currency. */
export const claimedInputVat = (ctx: WorkspaceContext, bill: VendorBillRow): number => claimedOn(claimEvents(ctx, bill));

/**
 * Something takes `minor` of the bill's input VAT back from `date` on. Null when on no day from then up to now more would be
 * given back than was claimed; else the first day that holds, or `never` when it holds on none (O1).
 */
export function claimBreaksUntil(ctx: WorkspaceContext, bill: VendorBillRow, minor: number, date: string): string | 'never' | null {
  if (minor <= 0) return null;
  const events = claimEvents(ctx, bill);
  const later = [...new Set(events.flatMap((e) => [e.date, ...(e.undoneOn === null ? [] : [e.undoneOn])]))].filter((d) => d > date).sort();
  const days = [date, ...later];
  const lastBad = days.findLastIndex((d) => claimedOn(events, d) < minor);
  return lastBad === -1 ? null : (days[lastBad + 1] ?? 'never');
}

/** The bill a prepayment came from, as a row. */
export const sourceBillOf = (ctx: WorkspaceContext, row: PrepaymentRow): VendorBillRow | undefined => (row.source_bill_id === null ? undefined : readVendorBillRow(ctx, row.source_bill_id));
