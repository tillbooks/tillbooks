/**
 * D237 (area 07 Kreditoren und Zahlungen), US-A17.23 to US-A17.25: the Kreditoren reads. Reads only; none writes.
 *
 *  - `vendorAging` (kr-rep-aging): the open bills per supplier in the A16 buckets, base currency, with the part not
 *    yet due on its own. Its own read rather than a `side` on A16's `aging_report` (area 03 owns that verb).
 *  - `vendorSpend` (kr-rep-spend): the posted bills per supplier and month, net and gross, base currency, credits
 *    subtracted.
 *  - `vendorStatement` (kr-rep-statement): the open items of one supplier at a Stichtag, for a Saldobestätigung: each
 *    bill's open amount at that date, the open credits and Anzahlungen, and the balance.
 *  - `vendorVorsteuer` (kr-rep-vorsteuer): the Vorsteuer per supplier and code for a period, read off the journal (the
 *    figure A07 files), from the bills' postings, their corrections, the credits and the Skonto of their payments.
 *  - `exportVendorBills` (kr-io-export): a locale-neutral CSV of the bills (or their payments): raw integers with the
 *    currency, never `1'234.50`; a header-only file when there is nothing.
 *  - `suggestVendorBillCoding` (kr-agent-coding): the account and VAT code of the supplier's last posted bill, a
 *    proposal (`bills.coding_suggest = last_bill`; `off` answers none).
 *
 * §H-TENANT on every query; suppliers over the merge identity.
 */
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString, requireDate, optionalDate, optionalId } from '../ledger/inputGuards.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { resolveContactRef, mergeIdentityRows } from '../sales/contact.js';
import { getSetting } from '../settings/settings.js';
import { listVendorBills, settledOnVendorBill } from './reads.js';
import type { VendorBillRow } from './reads.js';
import { effectiveBillCoding } from './billCorrections.js';
import { formulaSafe } from '../tabular/formulaSafe.js';
import { bookToday } from '../time/day.js';

function identityOf(ctx: WorkspaceContext, vendorId: string): string[] {
  return mergeIdentityRows(ctx, resolveContactRef(ctx, vendorId)?.id ?? vendorId);
}

function nameOf(ctx: WorkspaceContext, contactId: string): { id: string; name: string | null } {
  const c = resolveContactRef(ctx, contactId);
  return { id: c?.id ?? contactId, name: c?.name ?? null };
}

// --- aging per supplier ------------------------------------------------------------------------------------

export function vendorAging(ctx: WorkspaceContext, input: { vendorId?: string } = {}): Result {
  const guard = optionalId(input.vendorId, 'vendorId');
  if (guard) return guard;
  // C7: every open bill, no ceiling, so the per-supplier totals tie to the Kreditoren header past 1000 bills.
  const list = listVendorBills(ctx, input.vendorId !== undefined ? { vendorId: input.vendorId, status: 'posted' } : { status: 'posted' }, { openOnly: true });
  if (!list.ok) return list;
  const data = list as unknown as {
    asOf: string;
    bucketKeys: string[];
    boundariesDays: number[];
    bills: { vendorId: string; vendorName: string | null; openMinor: number; baseOpenMinor: number | null; bucket: string; overdue: boolean }[];
  };
  const rows = new Map<string, { vendorId: string; vendorName: string | null; notDueMinor: number; buckets: Record<string, number>; totalMinor: number; bills: number }>();
  for (const b of data.bills) {
    if (b.openMinor <= 0) continue;
    const row = rows.get(b.vendorId) ?? { vendorId: b.vendorId, vendorName: b.vendorName, notDueMinor: 0, buckets: Object.fromEntries(data.bucketKeys.map((k) => [k, 0])), totalMinor: 0, bills: 0 };
    const base = b.baseOpenMinor ?? 0;
    row.buckets[b.bucket] = (row.buckets[b.bucket] ?? 0) + base;
    if (!b.overdue) row.notDueMinor += base;
    row.totalMinor += base;
    row.bills += 1;
    rows.set(b.vendorId, row);
  }
  const vendors = [...rows.values()].sort((a, b) => b.totalMinor - a.totalMinor || (a.vendorName ?? '').localeCompare(b.vendorName ?? ''));
  return ok({ asOf: data.asOf, baseCurrency: baseCurrencyOf(ctx), bucketKeys: data.bucketKeys, boundariesDays: data.boundariesDays, vendors, totalMinor: vendors.reduce((n, v) => n + v.totalMinor, 0) });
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
      `SELECT contact_id, credit_date, net_minor, gross_minor FROM vendor_credit
        WHERE workspace_id = ? AND status = 'posted' AND credit_date >= ? AND credit_date <= ?`,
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
  for (const c of credits) {
    if (wanted !== null && !wanted.has(c.contact_id)) continue;
    add(c.contact_id, c.credit_date, -c.net_minor, -c.gross_minor);
  }
  const vendors = [...out.values()].sort((a, b) => b.netMinor - a.netMinor);
  return ok({ from: input.from, to: input.to, baseCurrency: baseCurrencyOf(ctx), vendors, netMinor: vendors.reduce((n, v) => n + v.netMinor, 0) });
}

// --- the statement ----------------------------------------------------------------------------------------

export function vendorStatement(ctx: WorkspaceContext, input: { vendorId: string; asOf?: string }): Result {
  const guard = requireString(input.vendorId, 'vendorId') ?? optionalDate(input.asOf, 'asOf');
  if (guard) return guard;
  const today = bookToday(ctx);
  const asOf = input.asOf ?? today;
  if (asOf > today) return err('invalid_input', { field: 'asOf', reason: 'a statement is of a past or present day' });
  const who = resolveContactRef(ctx, input.vendorId);
  if (who === undefined || who === null) return err('not_found', { field: 'vendorId', vendorId: input.vendorId });
  const identity = identityOf(ctx, who.id);
  const marks = identity.map(() => '?').join(', ');
  const bills = ctx.store.db
    .prepare(
      `SELECT vb.*, re.date AS reversal_date FROM vendor_bill vb
         LEFT JOIN journal_entry re ON re.id = vb.reversal_entry_id AND re.workspace_id = vb.workspace_id
        WHERE vb.workspace_id = ? AND vb.contact_id IN (${marks}) AND vb.status <> 'draft' AND vb.bill_date <= ?
        ORDER BY vb.bill_date, vb.rowid`,
    )
    .all(ctx.workspaceId, ...identity, asOf) as (VendorBillRow & { reversal_date: string | null })[];
  const items = [];
  for (const b of bills) {
    if (b.reversal_date !== null && b.reversal_date <= asOf) continue;
    if (b.status === 'void' && b.reversal_entry_id === null) continue;
    const open = b.payable_minor - settledOnVendorBill(ctx, b.id, asOf);
    if (open <= 0) continue;
    items.push({ kind: 'bill', id: b.id, date: b.bill_date, dueDate: b.due_date, reference: b.vendor_reference, currency: b.currency, grossMinor: b.payable_minor, openMinor: open });
  }
  const credits = ctx.store.db
    .prepare(`SELECT id, credit_date, vendor_reference, currency, gross_minor, status, void_date FROM vendor_credit WHERE workspace_id = ? AND contact_id IN (${marks}) AND status <> 'draft' AND credit_date <= ?`)
    .all(ctx.workspaceId, ...identity, asOf) as { id: string; credit_date: string; vendor_reference: string | null; currency: string; gross_minor: number; status: string; void_date: string | null }[];
  for (const c of credits) {
    if (c.status === 'void' && c.void_date !== null && c.void_date <= asOf) continue;
    const used = ctx.store.db
      .prepare(
        `SELECT (SELECT COALESCE(SUM(amount_minor), 0) FROM vendor_credit_application WHERE workspace_id = ? AND credit_id = ? AND application_date <= ?)
              + (SELECT COALESCE(SUM(amount_minor), 0) FROM vendor_credit_refund WHERE workspace_id = ? AND credit_id = ? AND refund_date <= ?) AS n`,
      )
      .get(ctx.workspaceId, c.id, asOf, ctx.workspaceId, c.id, asOf) as { n: number };
    const open = c.gross_minor - used.n;
    if (open > 0) items.push({ kind: 'credit', id: c.id, date: c.credit_date, dueDate: null, reference: c.vendor_reference, currency: c.currency, grossMinor: -c.gross_minor, openMinor: -open });
  }
  const byCurrency: Record<string, number> = {};
  for (const it of items) byCurrency[it.currency] = (byCurrency[it.currency] ?? 0) + it.openMinor;
  return ok({ vendorId: who.id, vendorName: who.name, asOf, items, balanceByCurrency: byCurrency });
}

// --- Vorsteuer per supplier --------------------------------------------------------------------------------

export function vendorVorsteuer(ctx: WorkspaceContext, input: { from: string; to: string }): Result {
  const guard = requireDate(input.from, 'from') ?? requireDate(input.to, 'to');
  if (guard) return guard;
  if (input.from > input.to) return err('invalid_input', { field: 'to', reason: 'to is before from' });
  // Every entry that moved a supplier's Vorsteuer, with the supplier it belongs to: a bill's posting and each of its
  // corrections, a credit's posting, and a payment that took a Skonto on a bill.
  const rows = ctx.store.db
    .prepare(
      `WITH owner(entry_id, contact_id) AS (
         SELECT entry_id, contact_id FROM vendor_bill WHERE workspace_id = ? AND entry_id IS NOT NULL
         UNION ALL SELECT c.entry_id, b.contact_id FROM vendor_bill_correction c JOIN vendor_bill b ON b.id = c.vendor_bill_id AND b.workspace_id = c.workspace_id WHERE c.workspace_id = ?
         UNION ALL SELECT entry_id, contact_id FROM vendor_credit WHERE workspace_id = ? AND entry_id IS NOT NULL
         UNION ALL SELECT DISTINCT p.journal_entry_id, b.contact_id FROM payment_allocation a
                     JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
                     JOIN vendor_bill b ON b.id = a.target_id AND b.workspace_id = a.workspace_id
                    WHERE a.workspace_id = ? AND a.target_kind = 'vendor_bill' AND a.skonto_minor > 0 AND p.journal_entry_id IS NOT NULL
       )
       SELECT o.contact_id AS contact_id, l.tax_code AS tax_code, SUM(COALESCE(l.tax_base_minor, 0)) AS base, SUM(COALESCE(l.tax_amount_minor, 0)) AS tax
         FROM owner o
         JOIN journal_entry e ON e.id = o.entry_id AND e.workspace_id = ? AND e.status = 'posted' AND e.date >= ? AND e.date <= ?
         JOIN journal_line l ON l.entry_id = e.id
        WHERE l.tax_code IS NOT NULL
        GROUP BY o.contact_id, l.tax_code`,
    )
    .all(ctx.workspaceId, ctx.workspaceId, ctx.workspaceId, ctx.workspaceId, ctx.workspaceId, input.from, input.to) as { contact_id: string; tax_code: string; base: number; tax: number }[];
  const out = new Map<string, { vendorId: string; vendorName: string | null; codes: { taxCode: string; baseMinor: number; taxMinor: number }[]; taxMinor: number }>();
  for (const r of rows) {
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

export function exportVendorBills(ctx: WorkspaceContext, input: { from?: string; to?: string; what?: string } = {}): Result {
  const guard = optionalDate(input.from, 'from') ?? optionalDate(input.to, 'to');
  if (guard) return guard;
  const what = input.what ?? 'bills';
  if (what !== 'bills' && what !== 'payments') return err('invalid_input', { field: 'what', allowed: ['bills', 'payments'] });
  const from = input.from ?? '0000-01-01';
  const to = input.to ?? '9999-12-31';
  let header: string[];
  let lines: unknown[][];
  if (what === 'bills') {
    header = ['id', 'vendor_id', 'vendor_name', 'bill_date', 'due_date', 'supply_date', 'vendor_reference', 'status', 'currency', 'net_minor', 'tax_code', 'tax_minor', 'gross_minor', 'payable_minor', 'open_minor', 'base_gross_minor', 'expense_account', 'cost_center_id'];
    const rows = ctx.store.db
      .prepare('SELECT * FROM vendor_bill WHERE workspace_id = ? AND bill_date >= ? AND bill_date <= ? ORDER BY bill_date, rowid')
      .all(ctx.workspaceId, from, to) as VendorBillRow[];
    lines = rows.map((b) => {
      const coding = effectiveBillCoding(ctx, b);
      const who = nameOf(ctx, b.contact_id);
      const acc = ctx.store.db.prepare('SELECT number FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, coding.expenseAccountId) as { number: string } | undefined;
      const open = b.status === 'posted' ? b.payable_minor - settledOnVendorBill(ctx, b.id) : 0;
      return [b.id, who.id, who.name, b.bill_date, b.due_date, b.supply_date, b.vendor_reference, b.status, b.currency, coding.netMinor, coding.taxCode, coding.taxAmountMinor, b.gross_minor, b.payable_minor, open, b.base_gross_minor, acc?.number ?? null, coding.costCenterId];
    });
  } else {
    header = ['payment_id', 'date', 'status', 'currency', 'vendor_bill_id', 'vendor_reference', 'vendor_name', 'amount_minor', 'skonto_minor', 'skonto_vat_minor'];
    const rows = ctx.store.db
      .prepare(
        `SELECT p.id, p.date, p.status, p.currency, a.target_id, a.amount_minor, a.skonto_minor, a.skonto_vat_minor, b.vendor_reference, b.contact_id
           FROM payment_allocation a
           JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
           JOIN vendor_bill b ON b.id = a.target_id AND b.workspace_id = a.workspace_id
          WHERE a.workspace_id = ? AND a.target_kind = 'vendor_bill' AND p.date >= ? AND p.date <= ?
          ORDER BY p.date, p.rowid`,
      )
      .all(ctx.workspaceId, from, to) as { id: string; date: string; status: string; currency: string; target_id: string; amount_minor: number; skonto_minor: number; skonto_vat_minor: number; vendor_reference: string | null; contact_id: string }[];
    lines = rows.map((r) => [r.id, r.date, r.status, r.currency, r.target_id, r.vendor_reference, nameOf(ctx, r.contact_id).name, r.amount_minor, r.skonto_minor, r.skonto_vat_minor]);
  }
  const csv = [header, ...lines].map((l) => l.map(csvCell).join(',')).join('\n') + '\n';
  return ok({ what, filename: `kreditoren-${what}-${bookToday(ctx)}.csv`, mime: 'text/csv', rows: lines.length, csv });
}

// --- the coding suggestion ---------------------------------------------------------------------------------

export function suggestVendorBillCoding(ctx: WorkspaceContext, input: { vendorId: string }): Result {
  const guard = requireString(input.vendorId, 'vendorId');
  if (guard) return guard;
  if (getSetting<string>(ctx, 'bills.coding_suggest') === 'off') return ok({ vendorId: input.vendorId, suggestion: null, reason: 'off' });
  const identity = identityOf(ctx, input.vendorId);
  const last = ctx.store.db
    .prepare(`SELECT * FROM vendor_bill WHERE workspace_id = ? AND contact_id IN (${identity.map(() => '?').join(', ')}) AND status = 'posted' ORDER BY bill_date DESC, rowid DESC LIMIT 1`)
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
