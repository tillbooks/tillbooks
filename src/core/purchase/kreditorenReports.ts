/**
 * D237 (area 07 Kreditoren und Zahlungen), US-A17.23 to US-A17.25: the Kreditoren reads. Reads only; none writes.
 *
 *  - `vendorAging` (kr-rep-aging): the open bills per supplier in the A16 buckets, base currency, with the part not
 *    yet due on its own. Its own read rather than a `side` on A16's `aging_report` (area 03 owns that verb).
 *  - `vendorSpend` (kr-rep-spend): the posted bills per supplier and month, net and gross, base currency, credits
 *    subtracted.
 *  - `vendorStatement` (kr-rep-statement): the open items of one supplier at a Stichtag, for a Saldobestätigung: each
 *    bill's open amount at that date, the open credits and money on account, the balance, and the Anzahlungen beside it.
 *  - `vendorVorsteuer` (kr-rep-vorsteuer): the Vorsteuer per supplier and code for a period, read off the journal (the
 *    figure A07 files), from the bills' postings, their corrections, the credits and the Skonto of their payments.
 *  - `exportVendorBills` (kr-io-export): a locale-neutral CSV of the bills (or their payments): raw integers with the
 *    currency, never `1'234.50`; a header-only file when there is nothing.
 *  - `suggestVendorBillCoding` (kr-agent-coding): the account and VAT code of the supplier's last posted bill, a
 *    proposal (`bills.coding_suggest = last_bill`; `off` answers none).
 *
 * §H-TENANT on every query; suppliers over the merge identity.
 */
import { agesOf } from './reads.js';
import { notPrepaymentInvoice, setOffCosts } from './setOffCosts.js';
import type { AgedPart } from './reads.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString, requireDate, optionalDate, optionalId } from '../ledger/inputGuards.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { resolveContactRef, mergeIdentityRows } from '../sales/contact.js';
import { getSetting } from '../settings/settings.js';
import { billOpenOn, listVendorBills, openBaseOf, openPayablesAsOf, payablePayments, payableTieAsOf, settledOnVendorBill } from './reads.js';
import type { VendorBillRow } from './reads.js';
import { nextDueOf } from './billDueReads.js';
import { supplierPrepaymentsOpenAsOf } from './prepaymentFacts.js';
import { ROLE_ACCOUNT_NUMBER } from '../payments/accounts.js';
import { bookedSkontoParts } from '../payments/payment.js';
import { effectiveBillCoding } from './billCorrections.js';
import { creditsOpenOn, creditUsedMinor } from './vendorCredit.js';
import { formulaSafe } from '../tabular/formulaSafe.js';
import { bookToday } from '../time/day.js';

function identityOf(ctx: WorkspaceContext, vendorId: string): string[] {
  return mergeIdentityRows(ctx, resolveContactRef(ctx, vendorId)?.id ?? vendorId);
}

function nameOf(ctx: WorkspaceContext, contactId: string): { id: string; name: string | null } {
  const c = resolveContactRef(ctx, contactId);
  return { id: c?.id ?? contactId, name: c?.name ?? null };
}

interface AgedBill {
  vendorId: string;
  vendorName: string | null;
  openMinor: number;
  baseOpenMinor: number | null;
  bucket: string;
  daysOverdue: number;
  parts?: AgedPart[];
}

// --- aging per supplier ------------------------------------------------------------------------------------

/**
 * bills-3 (22.12.2026): every open bill counts in EXACTLY ONE column (a bill due in parts: each open part in one, D342). A bill not past its due date is `notDueMinor`;
 * the first bucket holds what is 1 day late up to its boundary. (The A16 rule files an age of 0 in the first bucket
 * too, which is right for a bucket but counted those bills twice here, beside the column that names them.) So per
 * supplier `notDueMinor` plus the buckets is `totalMinor`, and `columnTotals` sum the same way to `totalMinor`, the
 * open total of `list_vendor_bills`.
 *
 * D341 (bills-past): `asOf` answers a past day, every bill, its open amount and its age as they stood then. Without a
 * supplier the answer also names the way from the bills to account 2000: the credits not set off and the money on
 * account that lower it (ERP error 19), the same figures as the list.
 */
export function vendorAging(ctx: WorkspaceContext, input: { vendorId?: string; asOf?: string } = {}): Result {
  const guard = optionalId(input.vendorId, 'vendorId') ?? optionalDate(input.asOf, 'asOf');
  if (guard) return guard;
  if (input.asOf !== undefined && input.asOf > bookToday(ctx)) return err('invalid_input', { field: 'asOf', reason: 'the aging is of a past or present day' });
  // C7: every open bill, no ceiling, so the per-supplier totals tie to the Kreditoren header past 1000 bills.
  const list = listVendorBills(ctx, { status: 'posted', ...(input.vendorId !== undefined ? { vendorId: input.vendorId } : {}), ...(input.asOf !== undefined ? { openAsOf: input.asOf } : {}) }, { openOnly: true });
  if (!list.ok) return list;
  const data = list as unknown as {
    asOf: string;
    bucketKeys: string[];
    boundariesDays: number[];
    bills: (AgedBill & { openAsOfMinor?: number; baseOpenAsOfMinor?: number | null; bucketAsOf?: string; daysOverdueAsOf?: number; partsAsOf?: AgedPart[] })[];
    openCreditMinor: number;
    onAccountMinor: number;
    settlementDifferenceMinor: number;
    revaluationMinor: number;
    payablesBalanceMinor: number;
    workspaceBaseTotalOpenMinor: number;
    reconciled: boolean;
  };
  const rows = new Map<string, { vendorId: string; vendorName: string | null; notDueMinor: number; buckets: Record<string, number>; totalMinor: number; bills: number }>();
  for (const bill of data.bills) {
    const b: AgedBill =
      input.asOf === undefined
        ? bill
        : { ...bill, openMinor: bill.openAsOfMinor ?? 0, baseOpenMinor: bill.baseOpenAsOfMinor ?? null, bucket: bill.bucketAsOf ?? bill.bucket, daysOverdue: bill.daysOverdueAsOf ?? 0, parts: bill.partsAsOf ?? [] };
    if (b.openMinor <= 0) continue;
    const row = rows.get(b.vendorId) ?? { vendorId: b.vendorId, vendorName: b.vendorName, notDueMinor: 0, buckets: Object.fromEntries(data.bucketKeys.map((k) => [k, 0])), totalMinor: 0, bills: 0 };
    const base = b.baseOpenMinor ?? 0;
    for (const age of agesOf(b)) {
      if (age.daysOverdue > 0) row.buckets[age.bucket] = (row.buckets[age.bucket] ?? 0) + (age.baseOpenMinor ?? 0);
      else row.notDueMinor += age.baseOpenMinor ?? 0;
    }
    row.totalMinor += base;
    row.bills += 1;
    rows.set(b.vendorId, row);
  }
  const vendors = [...rows.values()].sort((a, b) => b.totalMinor - a.totalMinor || (a.vendorName ?? '').localeCompare(b.vendorName ?? ''));
  const columnTotals = {
    notDueMinor: vendors.reduce((n, v) => n + v.notDueMinor, 0),
    buckets: Object.fromEntries(data.bucketKeys.map((k) => [k, vendors.reduce((n, v) => n + (v.buckets[k] ?? 0), 0)])),
  };
  // The way to 2000 is the whole book's: beside one supplier's bills it would be a figure about something else. Every
  // step is named, so total - openCredit - notOnDay - onAccount + settlementDifference + revaluation is what `reconciled`
  // compares with the ledger: 2000 also holds a year-end valuation and an explained exchange difference (A22 §4a).
  const totalMinor = vendors.reduce((n, v) => n + v.totalMinor, 0);
  const notOnDayMinor = totalMinor - data.openCreditMinor - data.workspaceBaseTotalOpenMinor;
  const toLedger =
    input.vendorId !== undefined
      ? {}
      : { openCreditMinor: data.openCreditMinor, notOnDayMinor, onAccountMinor: data.onAccountMinor, settlementDifferenceMinor: data.settlementDifferenceMinor, revaluationMinor: data.revaluationMinor, payablesBalanceMinor: data.payablesBalanceMinor, reconciled: data.reconciled };
  return ok({ asOf: data.asOf, baseCurrency: baseCurrencyOf(ctx), bucketKeys: data.bucketKeys, boundariesDays: data.boundariesDays, vendors, columnTotals, totalMinor, ...toLedger });
}

// --- spend per supplier ------------------------------------------------------------------------------------

export function vendorSpend(ctx: WorkspaceContext, input: { from: string; to: string; vendorId?: string }): Result {
  const guard = requireDate(input.from, 'from') ?? requireDate(input.to, 'to') ?? optionalId(input.vendorId, 'vendorId');
  if (guard) return guard;
  if (input.from > input.to) return err('invalid_input', { field: 'to', reason: 'to is before from' });
  // D237 (kr-line-retention): a released retention is no spend of its own (its bill counted the full amount).
  const clauses = [
    "workspace_id = ?",
    "status = 'posted'",
    'bill_date >= ?',
    'bill_date <= ?',
    'id NOT IN (SELECT r.release_bill_id FROM bill_retention_release r WHERE r.workspace_id = vendor_bill.workspace_id)',
    // A47: an Anzahlungsrechnung is no purchase yet, its final bill is.
    notPrepaymentInvoice('vendor_bill'),
  ];
  const params: string[] = [ctx.workspaceId, input.from, input.to];
  if (input.vendorId !== undefined) {
    const identity = identityOf(ctx, input.vendorId);
    clauses.push(`contact_id IN (${identity.map(() => '?').join(', ')})`);
    params.push(...identity);
  }
  const bills = ctx.store.db.prepare(`SELECT * FROM vendor_bill WHERE ${clauses.join(' AND ')}`).all(...params) as VendorBillRow[];
  const credits = ctx.store.db
    .prepare(
      `SELECT contact_id, credit_date, COALESCE(base_net_minor, net_minor) AS net_minor, COALESCE(base_gross_minor, gross_minor) AS gross_minor FROM vendor_credit
        WHERE workspace_id = ? AND status = 'posted' AND credit_date >= ? AND credit_date <= ?
          AND NOT EXISTS (SELECT 1 FROM vendor_bill_prepayment mark WHERE mark.workspace_id = vendor_credit.workspace_id AND mark.vendor_bill_id = vendor_credit.corrects_bill_id)`,
    )
    .all(ctx.workspaceId, input.from, input.to) as { contact_id: string; credit_date: string; net_minor: number; gross_minor: number }[];
  const out = new Map<string, { vendorId: string; vendorName: string | null; months: Record<string, { netMinor: number; grossMinor: number }>; netMinor: number; grossMinor: number }>();
  const add = (contactId: string, date: string, net: number, gross: number) => {
    const who = nameOf(ctx, contactId);
    const row = out.get(who.id) ?? { vendorId: who.id, vendorName: who.name, months: {}, netMinor: 0, grossMinor: 0 };
    const month = date.slice(0, 7);
    const m = row.months[month] ?? { netMinor: 0, grossMinor: 0 };
    m.netMinor += net;
    m.grossMinor += gross;
    row.months[month] = m;
    row.netMinor += net;
    row.grossMinor += gross;
    out.set(who.id, row);
  };
  for (const b of bills) {
    const coding = effectiveBillCoding(ctx, b);
    add(b.contact_id, b.bill_date, coding.baseNetMinor ?? coding.netMinor, b.base_gross_minor ?? b.gross_minor);
  }
  const wanted = input.vendorId !== undefined ? new Set(identityOf(ctx, input.vendorId)) : null;
  // A47: what a set-off booked on the cost of a bill belongs to it: what it does not show, a kept input VAT, a difference.
  for (const r of setOffCosts(ctx)) {
    if (r.billDate < input.from || r.billDate > input.to || (wanted !== null && !wanted.has(r.contactId))) continue;
    add(r.contactId, r.billDate, r.netBaseMinor, r.grossBaseMinor);
  }
  for (const c of credits) {
    if (wanted !== null && !wanted.has(c.contact_id)) continue;
    add(c.contact_id, c.credit_date, -c.net_minor, -c.gross_minor);
  }
  const vendors = [...out.values()].sort((a, b) => b.netMinor - a.netMinor);
  return ok({ from: input.from, to: input.to, baseCurrency: baseCurrencyOf(ctx), vendors, netMinor: vendors.reduce((n, v) => n + v.netMinor, 0) });
}

// --- the statement ----------------------------------------------------------------------------------------

/** One open item of a supplier on a day: what we owe is positive, what lowers it negative, in its own currency and in the book's. */
export interface SupplierOpenItem {
  kind: 'bill' | 'credit' | 'on_account';
  id: string;
  /** The contact the record names, before any merge; null for money sent without a supplier. */
  contactId: string | null;
  date: string;
  dueDate: string | null;
  parts?: unknown[];
  reference: string | null;
  currency: string;
  grossMinor: number;
  openMinor: number;
  baseOpenMinor: number;
}

/** The open items on `asOf`, of the contacts of one identity or (null) of every supplier: one derivation for both readings. */
function supplierItemsOn(ctx: WorkspaceContext, identity: readonly string[] | null, asOf: string): SupplierOpenItem[] {
  const base = baseCurrencyOf(ctx);
  const who = identity === null ? null : JSON.stringify(identity);
  const of = (column: string): string => (who === null ? '' : `AND ${column} IN (SELECT value FROM json_each(@who))`);
  const bound = { ws: ctx.workspaceId, asOf, ...(who === null ? {} : { who }) };
  const bills = ctx.store.db
    .prepare(
      `SELECT vb.*, re.date AS reversal_date FROM vendor_bill vb
         LEFT JOIN journal_entry re ON re.id = vb.reversal_entry_id AND re.workspace_id = vb.workspace_id
        WHERE vb.workspace_id = @ws ${of('vb.contact_id')} AND vb.status <> 'draft' AND (vb.bill_date <= @asOf OR re.date <= @asOf)
        ORDER BY vb.bill_date, vb.rowid`,
    )
    .all(bound) as (VendorBillRow & { reversal_date: string | null })[];
  const items: SupplierOpenItem[] = [];
  for (const b of bills) {
    if (b.status === 'void' && b.reversal_entry_id === null) continue;
    // Voided by the day, the bill claims nothing any more, but a payment reversed on a later day still stands against it.
    const gone = b.reversal_date !== null && b.reversal_date <= asOf;
    const { faceMinor: open, baseMinor } = billOpenOn(ctx, b, asOf);
    // The remainder with its sign: paid twice by that day and one reversed only later, or paid in full while a set-off still
    // counted (US-A49.5, released on a later day). The bill is overpaid on the days between, and 2000 says the same.
    if (open === 0) continue;
    // Parts are what is still to be paid: a voided bill has none.
    const due = gone ? { dueDate: b.due_date, parts: [] } : nextDueOf(ctx, b, b.payable_minor - open, asOf);
    items.push({ kind: 'bill', id: b.id, contactId: b.contact_id, date: b.bill_date, dueDate: due.dueDate, ...(due.parts.length > 0 ? { parts: due.parts } : {}), reference: b.vendor_reference, currency: b.currency, grossMinor: gone ? 0 : b.payable_minor, openMinor: open, baseOpenMinor: baseMinor });
  }
  const credits = ctx.store.db
    .prepare(`SELECT id, contact_id, credit_date, vendor_reference, currency, gross_minor, status, void_date FROM vendor_credit WHERE workspace_id = @ws ${of('contact_id')} AND status <> 'draft' AND (credit_date <= @asOf OR (status = 'void' AND void_date <= @asOf))`)
    .all(bound) as { id: string; contact_id: string; credit_date: string; vendor_reference: string | null; currency: string; gross_minor: number; status: string; void_date: string | null }[];
  const creditBase = credits.length === 0 ? new Map<string, number>() : new Map(creditsOpenOn(ctx, asOf).map((c) => [c.id, c.baseMinor]));
  for (const c of credits) {
    if (c.status === 'void' && c.void_date !== null && c.void_date <= asOf) {
      // Voided on a day before its own date: on the days between 2000 holds the reversal alone, as with a bill.
      const alone = c.credit_date > asOf ? creditBase.get(c.id) : undefined;
      if (alone !== undefined) items.push({ kind: 'credit', id: c.id, contactId: c.contact_id, date: c.credit_date, dueDate: null, reference: c.vendor_reference, currency: c.currency, grossMinor: 0, openMinor: c.gross_minor, baseOpenMinor: -alone });
      continue;
    }
    const open = c.gross_minor - creditUsedMinor(ctx, c.id, asOf);
    // Below zero: paid back by the supplier while a set-off, released on a later day, still used it.
    if (open !== 0) items.push({ kind: 'credit', id: c.id, contactId: c.contact_id, date: c.credit_date, dueDate: null, reference: c.vendor_reference, currency: c.currency, grossMinor: -c.gross_minor, openMinor: -open, baseOpenMinor: -(creditBase.get(c.id) ?? open) });
  }
  // ERP error 10: money the supplier already has without a bill sits on 2000 against the bills, so the statement names it.
  // The same rest `supplierOnAccountMinor` ties with, per payment and in its own currency: money set off against a bill
  // dated after the day was still on account on it.
  const parked = ctx.store.db
    .prepare(
      `SELECT p.id, p.counterparty_id, p.date, p.direction, p.reference_value AS reference, p.currency, p.amount_minor,
              COALESCE((SELECT SUM(n.amount_minor) FROM payment_refund_netting n
                              JOIN payment o ON o.workspace_id = n.workspace_id
                                            AND o.id = CASE WHEN n.guthaben_payment_id = p.id THEN n.refund_payment_id ELSE n.guthaben_payment_id END
                              LEFT JOIN journal_entry orev ON orev.id = o.reversal_entry_id AND orev.workspace_id = o.workspace_id
                             WHERE n.workspace_id = p.workspace_id AND p.id IN (n.guthaben_payment_id, n.refund_payment_id)
                               AND o.date <= @asOf AND (orev.date IS NULL OR orev.date > @asOf)), 0) AS netted
         FROM payment p
         LEFT JOIN journal_entry rev ON rev.id = p.reversal_entry_id AND rev.workspace_id = p.workspace_id
        WHERE p.workspace_id = @ws ${of('p.counterparty_id')} AND (p.date <= @asOf) <> (rev.date IS NOT NULL AND rev.date <= @asOf)
          AND EXISTS (SELECT 1 FROM journal_line l JOIN account acc ON acc.id = l.account_id AND acc.workspace_id = p.workspace_id
                       WHERE l.entry_id = p.journal_entry_id AND acc.number = @payable)
        ORDER BY p.date, p.rowid`,
    )
    .all({ ...bound, payable: ROLE_ACCOUNT_NUMBER.payable }) as { id: string; counterparty_id: string | null; date: string; direction: string; reference: string | null; currency: string; amount_minor: number; netted: number }[];
  const onAccount = new Map(payablePayments(ctx, asOf).map((p) => [p.paymentId, p]));
  for (const p of parked) {
    // What we paid lowers what we owe; what the supplier sent back raises it again. Reversed on a day before its own date,
    // 2000 holds the reversal alone on the days between: the other way round.
    const alone = p.date > asOf;
    const sign = (p.direction === 'outgoing' ? -1 : 1) * (alone ? -1 : 1);
    const stands = Math.abs(onAccount.get(p.id)?.parkedMinor ?? 0);
    const rest = stands - p.netted;
    if (rest <= 0) continue;
    // The francs of the part still standing: all of them, or its share when a refund took some of the money back.
    const francs = Math.abs(onAccount.get(p.id)?.parkedBaseMinor ?? 0);
    const baseRest = p.currency === base ? rest : p.netted === 0 ? francs : Number((BigInt(francs) * BigInt(rest) * 2n + BigInt(stands)) / (BigInt(stands) * 2n));
    items.push({ kind: 'on_account', id: p.id, contactId: p.counterparty_id, date: p.date, dueDate: null, reference: p.reference, currency: p.currency, grossMinor: alone ? 0 : sign * p.amount_minor, openMinor: sign * rest, baseOpenMinor: sign * baseRest });
  }
  return items;
}

/**
 * Every open item of every supplier on `asOf`, the creditor side of the open items of all companies (US-A46.16, .123):
 * the statement's own items, each with the supplier that lives (a merged contact answers its survivor). Their sum is held
 * against account 2000 less what the ledger itself explains: `reconciliationDifferenceMinor`, as `list_open_items` has it.
 */
export function vendorOpenItems(ctx: WorkspaceContext, input: { asOf: string }): Result {
  const guard = requireDate(input.asOf, 'asOf');
  if (guard) return guard;
  const names = new Map<string, { id: string; name: string | null }>();
  const items = supplierItemsOn(ctx, null, input.asOf).map(({ contactId, ...item }) => {
    if (contactId === null) return { ...item, vendorId: null, vendorName: null };
    const who = names.get(contactId) ?? nameOf(ctx, contactId);
    names.set(contactId, who);
    return { ...item, vendorId: who.id, vendorName: who.name };
  });
  const { settlementDifferenceMinor, payablesBalanceMinor, revaluationMinor } = payableTieAsOf(ctx, input.asOf);
  const difference = items.reduce((n, i) => n + i.baseOpenMinor, 0) + settlementDifferenceMinor - (payablesBalanceMinor - revaluationMinor);
  return ok({ asOf: input.asOf, baseCurrency: baseCurrencyOf(ctx), items, reconciliationDifferenceMinor: difference });
}

export function vendorStatement(ctx: WorkspaceContext, input: { vendorId: string; asOf?: string }): Result {
  const guard = requireString(input.vendorId, 'vendorId') ?? optionalDate(input.asOf, 'asOf');
  if (guard) return guard;
  const today = bookToday(ctx);
  const asOf = input.asOf ?? today;
  if (asOf > today) return err('invalid_input', { field: 'asOf', reason: 'a statement is of a past or present day' });
  const who = resolveContactRef(ctx, input.vendorId);
  if (who === undefined || who === null) return err('not_found', { field: 'vendorId', vendorId: input.vendorId });
  const identity = identityOf(ctx, who.id);
  const items = supplierItemsOn(ctx, identity, asOf).map(({ contactId: _contact, baseOpenMinor: _base, ...item }) => item);
  // An Anzahlung is on its own account (1190), not on 2000: beside the balance, never in it.
  const prepayments = supplierPrepaymentsOpenAsOf(ctx, identity, asOf);
  const byCurrency: Record<string, number> = {};
  for (const it of items) byCurrency[it.currency] = (byCurrency[it.currency] ?? 0) + it.openMinor;
  return ok({ vendorId: who.id, vendorName: who.name, asOf, items, balanceByCurrency: byCurrency, prepayments });
}

// --- Vorsteuer per supplier --------------------------------------------------------------------------------

interface TaggedRow {
  entry_id: string;
  contact_id: string;
  tax_code: string;
  base: number;
  tax: number;
}

/** One supplier's part of a payment's Skonto on one VAT code, in francs, as the payment booked it. */
interface SkontoTaken {
  supplier: string;
  taxCode: string | null;
  net: number;
  tax: number;
}

/**
 * The Skonto of the payment behind an entry (its own, or its reversal), per bill and code, as the payment wrote it down:
 * never worked out from the sum of the entry.
 */
function skontoOf(ctx: WorkspaceContext, entryId: string): SkontoTaken[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT b.id AS bill, b.contact_id AS contact_id, a.skonto_minor AS skonto, a.skonto_vat_minor AS skontoVat, a.skonto_parts AS parts, p.journal_entry_id AS booked
         FROM payment p
         JOIN payment_allocation a ON a.payment_id = p.id AND a.workspace_id = p.workspace_id AND a.target_kind = 'vendor_bill' AND a.skonto_minor > 0
         JOIN vendor_bill b ON b.id = a.target_id AND b.workspace_id = a.workspace_id
         JOIN journal_entry e ON e.id = ? AND e.workspace_id = p.workspace_id
        WHERE p.workspace_id = ? AND p.journal_entry_id IN (e.id, e.reverses_entry_id)`,
    )
    .all(entryId, ctx.workspaceId) as { bill: string; contact_id: string; skonto: number; skontoVat: number; parts: string | null; booked: string }[];
  return rows.flatMap((r) => {
    const supplier = nameOf(ctx, r.contact_id).id;
    const parts = bookedSkontoParts(ctx, r.bill, { entryId: r.booked, skonto: r.skonto, skontoVat: r.skontoVat, parts: r.parts });
    return (Array.isArray(parts) ? parts : []).map((p) => ({ supplier, taxCode: p.taxCode, net: p.netMinor, tax: p.taxMinor }));
  });
}

/** An amount over weights of one sign, whole Rappen, the rest on the largest. */
function spread(amount: number, weights: readonly number[]): number[] {
  const all = weights.reduce((n, w) => n + w, 0);
  if (all === 0) return weights.map((_, i) => (i === 0 ? amount : 0));
  const out = weights.map((w) => Math.round((amount * w) / all));
  const home = weights.indexOf(Math.max(...weights));
  out[home] = (out[home] as number) + amount - out.reduce((n, v) => n + v, 0);
  return out;
}

/** One payment over bills of several suppliers: each gets on each code what its own bills took. */
function bySupplier(ctx: WorkspaceContext, entryId: string, suppliers: readonly string[], rows: readonly TaggedRow[]): TaggedRow[] {
  const taken = skontoOf(ctx, entryId);
  return rows.flatMap((r) => {
    const own = taken.filter((t) => r.tax_code === 'none' || t.taxCode === r.tax_code);
    const of = (figure: 'net' | 'tax', from = own): number[] => suppliers.map((s) => from.reduce((n, t) => (t.supplier === s ? n + t[figure] : n), 0));
    // A Rappen of tax on parts too small to carry one goes by what each took, never to whoever stands first.
    const weigh = (figure: 'net' | 'tax'): number[] => [of(figure), of('net')].find((w) => w.some((n) => n !== 0)) ?? of('net', taken);
    const base = spread(r.base, weigh('net'));
    const tax = spread(r.tax, weigh('tax'));
    return suppliers.map((contact_id, i) => ({ ...r, contact_id, base: base[i] as number, tax: tax[i] as number })).filter((x) => x.base !== 0 || x.tax !== 0);
  });
}

/**
 * What each entry moved on the input VAT accounts, in francs, by its codes. An entry without a line there claimed nothing
 * (Saldo). Each code is converted by itself, never as a share of a sum: a correction from one code to another adds up to 0.
 * The rules: docs/planning/design/supplier-tax-reports-paper.md, §1.
 */
function claimedInFrancs(ctx: WorkspaceContext, rows: readonly TaggedRow[]): TaggedRow[] {
  const read = ctx.store.db.prepare(
    `SELECT COALESCE(SUM(a.number IN (@vat, @investment)), 0) AS vatLines,
            COALESCE(SUM(CASE WHEN a.number IN (@vat, @investment) THEN l.base_debit_minor - l.base_credit_minor END), 0) AS claimed,
            SUM(l.debit_minor + l.credit_minor) AS face, SUM(l.base_debit_minor + l.base_credit_minor) AS francs
       FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id AND a.workspace_id = e.workspace_id
      WHERE e.workspace_id = @ws AND l.entry_id = @entry`,
  );
  // An entry is read once, also where it belongs to two suppliers or to two that were joined since.
  const perEntry = new Map<string, Map<string, TaggedRow[]>>();
  for (const r of rows) {
    const contacts = perEntry.get(r.entry_id) ?? new Map<string, TaggedRow[]>();
    contacts.set(r.contact_id, [...(contacts.get(r.contact_id) ?? []), r]);
    perEntry.set(r.entry_id, contacts);
  }
  return [...perEntry.values()].flatMap((contacts) => {
    const tagged = [...contacts.values()][0] as TaggedRow[];
    const suppliers = [...new Set([...contacts.keys()].map((id) => nameOf(ctx, id).id))];
    const figures = figuresOf(tagged);
    return suppliers.length === 1 ? figures : bySupplier(ctx, (tagged[0] as TaggedRow).entry_id, suppliers, figures);
  });

  function figuresOf(tagged: readonly TaggedRow[]): TaggedRow[] {
    const first = tagged[0] as TaggedRow;
    const { vatLines, claimed, face, francs } = read.get({ vat: ROLE_ACCOUNT_NUMBER.inputVat, investment: ROLE_ACCOUNT_NUMBER.inputVatInvestment, ws: ctx.workspaceId, entry: first.entry_id }) as {
      vatLines: number; claimed: number; face: number; francs: number;
    };
    const inFrancs = (minor: number): number => (face === 0 ? minor : Math.round((minor * francs) / face));
    const out = tagged.map((r) => ({ ...r, base: inFrancs(r.base), tax: inFrancs(r.tax) }));
    if (vatLines === 0) return out.filter((r) => r.tax === 0);
    const rest = claimed - out.reduce((n, r) => n + r.tax, 0);
    if (Math.abs(rest) > out.length) return [...out, { ...first, tax_code: 'none', base: 0, tax: rest }];
    const largest = out.reduce((best, r) => (Math.abs(r.tax) > Math.abs(best.tax) ? r : best));
    largest.tax += rest;
    return out;
  }
}

export function vendorVorsteuer(ctx: WorkspaceContext, input: { from: string; to: string }): Result {
  const guard = requireDate(input.from, 'from') ?? requireDate(input.to, 'to');
  if (guard) return guard;
  if (input.from > input.to) return err('invalid_input', { field: 'to', reason: 'to is before from' });
  // Every entry that moved a supplier's Vorsteuer, with the supplier it belongs to: a bill's posting and each of its
  // corrections, a credit's posting, a use of an Anzahlung, and a payment that took a Skonto on a bill. Each with its
  // reversal: what was taken back moved the Vorsteuer on its own day.
  const rows = ctx.store.db
    .prepare(
      `WITH owner(entry_id, contact_id) AS (
         SELECT entry_id, contact_id FROM vendor_bill WHERE workspace_id = ? AND entry_id IS NOT NULL
         UNION ALL SELECT c.entry_id, b.contact_id FROM vendor_bill_correction c JOIN vendor_bill b ON b.id = c.vendor_bill_id AND b.workspace_id = c.workspace_id WHERE c.workspace_id = ?
         UNION ALL SELECT entry_id, contact_id FROM vendor_credit WHERE workspace_id = ? AND entry_id IS NOT NULL
         UNION ALL SELECT u.entry_id, sp.contact_id FROM (
                     SELECT workspace_id, prepayment_id, entry_id FROM supplier_prepayment_application
                     UNION ALL SELECT workspace_id, prepayment_id, entry_id FROM supplier_prepayment_refund
                     UNION ALL SELECT workspace_id, prepayment_id, entry_id FROM supplier_prepayment_write_off) u
                     JOIN supplier_prepayment sp ON sp.id = u.prepayment_id AND sp.workspace_id = u.workspace_id WHERE u.workspace_id = ?
         UNION ALL SELECT DISTINCT p.journal_entry_id, b.contact_id FROM payment_allocation a
                     JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
                     JOIN vendor_bill b ON b.id = a.target_id AND b.workspace_id = a.workspace_id
                    WHERE a.workspace_id = ? AND a.target_kind = 'vendor_bill' AND a.skonto_minor > 0 AND p.journal_entry_id IS NOT NULL
       ), moved(entry_id, contact_id) AS (
         SELECT entry_id, contact_id FROM owner
         UNION ALL SELECT r.id, o.contact_id FROM owner o JOIN journal_entry r ON r.workspace_id = ? AND r.reverses_entry_id = o.entry_id
       )
       SELECT e.id AS entry_id, o.contact_id AS contact_id, l.tax_code AS tax_code, SUM(COALESCE(l.tax_base_minor, 0)) AS base, SUM(COALESCE(l.tax_amount_minor, 0)) AS tax
         FROM moved o
         JOIN journal_entry e ON e.id = o.entry_id AND e.workspace_id = ? AND e.status = 'posted' AND e.date >= ? AND e.date <= ?
         JOIN journal_line l ON l.entry_id = e.id
        WHERE l.tax_code IS NOT NULL
        GROUP BY e.id, o.contact_id, l.tax_code
        ORDER BY e.date, e.id, l.tax_code`,
    )
    .all(...Array<string>(7).fill(ctx.workspaceId), input.from, input.to) as TaggedRow[];
  const out = new Map<string, { vendorId: string; vendorName: string | null; codes: { taxCode: string; baseMinor: number; taxMinor: number }[]; taxMinor: number }>();
  for (const r of claimedInFrancs(ctx, rows)) {
    const who = nameOf(ctx, r.contact_id);
    const row = out.get(who.id) ?? { vendorId: who.id, vendorName: who.name, codes: [], taxMinor: 0 };
    const code = row.codes.find((c) => c.taxCode === r.tax_code);
    if (code) {
      code.baseMinor += r.base;
      code.taxMinor += r.tax;
    } else row.codes.push({ taxCode: r.tax_code, baseMinor: r.base, taxMinor: r.tax });
    row.taxMinor += r.tax;
    out.set(who.id, row);
  }
  const vendors = [...out.values()].sort((a, b) => b.taxMinor - a.taxMinor);
  return ok({ from: input.from, to: input.to, vendors, taxMinor: vendors.reduce((n, v) => n + v.taxMinor, 0) });
}

// --- CSV export --------------------------------------------------------------------------------------------

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  const s = formulaSafe(String(v));
  return /[",\n\r;]/.test(s) || s !== String(v) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function exportVendorBills(ctx: WorkspaceContext, input: { from?: string; to?: string; what?: string; openAsOf?: string } = {}): Result {
  const guard = optionalDate(input.from, 'from') ?? optionalDate(input.to, 'to') ?? optionalDate(input.openAsOf, 'openAsOf');
  if (guard) return guard;
  const what = input.what ?? 'bills';
  if (what !== 'bills' && what !== 'payments') return err('invalid_input', { field: 'what', allowed: ['bills', 'payments'] });
  const from = input.from ?? '0000-01-01';
  const to = input.to ?? '9999-12-31';
  // closing-1: with a day the file is that day: the bills `list_vendor_bills` answers for it with what was open on each
  // (and its base amount, so the column adds up to the list's total), or the payments dated up to it.
  const day = input.openAsOf;
  const openThen = day === undefined ? null : new Set(openPayablesAsOf(ctx, day).ids);
  let header: string[];
  let lines: unknown[][];
  if (what === 'bills') {
    header = ['id', 'vendor_id', 'vendor_name', 'bill_date', 'due_date', 'supply_date', 'vendor_reference', 'status', 'currency', 'net_minor', 'tax_code', 'tax_minor', 'gross_minor', 'payable_minor', 'open_minor', 'base_gross_minor', 'expense_account', 'cost_center_id', ...(day === undefined ? [] : ['base_open_minor', 'open_as_of'])];
    const all = ctx.store.db
      .prepare('SELECT * FROM vendor_bill WHERE workspace_id = ? AND bill_date >= ? AND bill_date <= ? ORDER BY bill_date, rowid')
      .all(ctx.workspaceId, from, to) as VendorBillRow[];
    const rows = openThen === null ? all : all.filter((b) => openThen.has(b.id));
    lines = rows.map((b) => {
      const coding = effectiveBillCoding(ctx, b);
      const who = nameOf(ctx, b.contact_id);
      const acc = ctx.store.db.prepare('SELECT number FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, coding.expenseAccountId) as { number: string } | undefined;
      const settled = settledOnVendorBill(ctx, b.id, day);
      const open = day !== undefined || b.status === 'posted' ? b.payable_minor - settled : 0;
      const ofDay = day === undefined ? [] : [openBaseOf(ctx, b, settled, day), day];
      // A bill due in parts names the day it is due next, as the list and the statement do.
      const dueDate = day === undefined && b.status !== 'posted' ? b.due_date : nextDueOf(ctx, b, settled, day).dueDate;
      return [b.id, who.id, who.name, b.bill_date, dueDate, b.supply_date, b.vendor_reference, day === undefined ? b.status : 'posted', b.currency, coding.netMinor, coding.taxCode, coding.taxAmountMinor, b.gross_minor, b.payable_minor, open, b.base_gross_minor, acc?.number ?? null, coding.costCenterId, ...ofDay];
    });
  } else {
    header = ['payment_id', 'date', 'status', 'currency', 'vendor_bill_id', 'vendor_reference', 'vendor_name', 'amount_minor', 'skonto_minor', 'skonto_vat_minor'];
    const rows = ctx.store.db
      .prepare(
        `SELECT p.id, p.date, p.status, rev.date AS reversed_on, p.currency, a.target_id, a.amount_minor, a.skonto_minor, a.skonto_vat_minor, b.vendor_reference, b.contact_id
           FROM payment_allocation a
           JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
           JOIN vendor_bill b ON b.id = a.target_id AND b.workspace_id = a.workspace_id
           LEFT JOIN journal_entry rev ON rev.id = p.reversal_entry_id AND rev.workspace_id = p.workspace_id
          WHERE a.workspace_id = ? AND a.target_kind = 'vendor_bill' AND p.date >= ? AND p.date <= ?
          ORDER BY p.date, p.rowid`,
      )
      .all(ctx.workspaceId, from, day !== undefined && day < to ? day : to) as { id: string; date: string; status: string; reversed_on: string | null; currency: string; target_id: string; amount_minor: number; skonto_minor: number; skonto_vat_minor: number; vendor_reference: string | null; contact_id: string }[];
    // A payment reversed after the day was still posted on it.
    lines = rows.map((r) => [r.id, r.date, day !== undefined && r.reversed_on !== null && r.reversed_on > day ? 'posted' : r.status, r.currency, r.target_id, r.vendor_reference, nameOf(ctx, r.contact_id).name, r.amount_minor, r.skonto_minor, r.skonto_vat_minor]);
  }
  const csv = [header, ...lines].map((l) => l.map(csvCell).join(',')).join('\n') + '\n';
  return ok({ what, filename: `kreditoren-${what}-${day ?? bookToday(ctx)}.csv`, mime: 'text/csv', rows: lines.length, csv });
}

// --- the coding suggestion ---------------------------------------------------------------------------------

export function suggestVendorBillCoding(ctx: WorkspaceContext, input: { vendorId: string }): Result {
  const guard = requireString(input.vendorId, 'vendorId');
  if (guard) return guard;
  if (getSetting<string>(ctx, 'bills.coding_suggest') === 'off') return ok({ vendorId: input.vendorId, suggestion: null, reason: 'off' });
  const identity = identityOf(ctx, input.vendorId);
  const last = ctx.store.db
    .prepare(`SELECT * FROM vendor_bill WHERE workspace_id = ? AND contact_id IN (${identity.map(() => '?').join(', ')}) AND status = 'posted' AND without_bill = 0 AND ${notPrepaymentInvoice('vendor_bill')} ORDER BY bill_date DESC, rowid DESC LIMIT 1`)
    .get(ctx.workspaceId, ...identity) as VendorBillRow | undefined;
  if (last === undefined) return ok({ vendorId: input.vendorId, suggestion: null, reason: 'no_posted_bill' });
  const coding = effectiveBillCoding(ctx, last);
  const acc = ctx.store.db
    .prepare('SELECT id, number, name, archived FROM account WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, coding.expenseAccountId) as { id: string; number: string; name: string; archived: number } | undefined;
  // A suggestion with an archived account or a code no longer active is dropped: it would be refused on post.
  if (acc === undefined || acc.archived === 1) return ok({ vendorId: input.vendorId, suggestion: null, reason: 'account_archived' });
  if (coding.taxCode !== null && coding.taxCode !== 'none') {
    const code = ctx.store.db.prepare('SELECT active FROM tax_code WHERE workspace_id = ? AND code = ?').get(ctx.workspaceId, coding.taxCode) as { active: number } | undefined;
    if (code === undefined || code.active !== 1) return ok({ vendorId: input.vendorId, suggestion: null, reason: 'tax_code_inactive' });
  }
  return ok({
    vendorId: input.vendorId,
    suggestion: { expenseAccountId: acc.id, expenseAccountNumber: acc.number, expenseAccountName: acc.name, taxCode: coding.taxCode, costCenterId: coding.costCenterId, fromVendorBillId: last.id, billDate: last.bill_date },
  });
}
