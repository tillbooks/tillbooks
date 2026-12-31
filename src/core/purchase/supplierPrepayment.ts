/**
 * A47 (D237, area 07 Kreditoren und Zahlungen): the Anzahlung to a supplier, row kr-cr-prepay.
 *
 *  - `createSupplierPrepayment` records an Anzahlung and books it: debit the prepayment account
 *    (`bank.anzahlung_supplier_account`, 1190 by default), credit the bank. The record names the supplier and,
 *    optionally, the purchase order, so 1190 has an owner (US-A47.1).
 *  - `applySupplierPrepayment` sets it off against the supplier's bill: debit 2000, credit 1190 for the applied
 *    amount; the bill's open amount falls (`settledOnVendorBill` counts the application). The Vorsteuer is NOT booked
 *    again: it is claimed on the supplier's bill, not on the transfer (US-A47.2).
 *  - `refundSupplierPrepayment` books the supplier's refund: debit the bank, credit 1190 (US-A47.4).
 *  - `voidSupplierPrepayment` reverses an Anzahlung nothing was set off against or refunded.
 *
 * An application or a refund whose entry is reversed (a raw reverse_entry, the A02 way back) stops counting, so
 * the bill and the Anzahlung reopen with the ledger. Book currency only in this build (a foreign Anzahlung is held at
 * its receipt rate by A39's conversion; its set-off against a foreign bill is an open point of D237). US-A47.3, the
 * Vorsteuer on an Anzahlungsrechnung, is not built: its default (`on_final_bill`) is today's behaviour.
 *
 * Money path: append-only (applications and refunds are trigger-frozen), idempotent on rows, §H-TENANT.
 */
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString, requireDate, optionalDate, optionalText } from '../ledger/inputGuards.js';
import { postEntry } from '../ledger/postEntry.js';
import { reverseOwnedEntry, SUPPLIER_PREPAYMENT_REVERSAL_OWNER } from '../ledger/reverseEntry.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { ROLE_ACCOUNT_NUMBER } from '../payments/accounts.js';
import { resolveContactRef, mergeIdentityRows } from '../sales/contact.js';
import { getSetting } from '../settings/settings.js';
import { readVendorBillRow, vendorBillEcho, settledOnVendorBill } from './reads.js';
import { bookToday } from '../time/day.js';

const PURCHASE_SOURCE = 'purchase';
const PAYABLE_ACCOUNT = '2000';

interface PrepaymentRow {
  id: string;
  workspace_id: string;
  contact_id: string;
  prepayment_date: string;
  amount_minor: number;
  currency: string;
  prepayment_account_id: string;
  bank_account_id: string;
  purchase_order_id: string | null;
  text: string | null;
  status: 'posted' | 'void';
  entry_id: string;
  reversal_entry_id: string | null;
  void_date: string | null;
  created_by: string;
  created_at: string;
}

class PrepaymentAbort extends Error {
  constructor(readonly result: Result) {
    super('supplier_prepayment_abort');
  }
}

function guarded(body: () => Result): Result {
  try {
    return body();
  } catch (e) {
    if (e instanceof PrepaymentAbort) return e.result;
    throw e;
  }
}

function readRow(ctx: WorkspaceContext, id: unknown): PrepaymentRow | undefined {
  if (typeof id !== 'string' || id === '') return undefined;
  return ctx.store.db
    .prepare('SELECT * FROM supplier_prepayment WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as PrepaymentRow | undefined;
}

/** The live sum of a child table (applications, refunds) whose entries were not reversed. */
function liveSum(ctx: WorkspaceContext, table: 'supplier_prepayment_application' | 'supplier_prepayment_refund', prepaymentId: string): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(c.amount_minor), 0) AS n FROM ${table} c
        WHERE c.workspace_id = ? AND c.prepayment_id = ?
          AND NOT EXISTS (SELECT 1 FROM journal_entry rev WHERE rev.workspace_id = c.workspace_id AND rev.reverses_entry_id = c.entry_id AND rev.status = 'posted')`,
    )
    .get(ctx.workspaceId, prepaymentId) as { n: number };
  return row.n;
}

/**
 * The Anzahlungen set off against one bill, for `settledOnVendorBill`. Unbounded: the live applications. Bounded by
 * `asOf`: each from its own date until its entry's reversal date.
 */
export function prepaymentAppliedToBill(ctx: WorkspaceContext, vendorBillId: string, asOf?: string): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(a.amount_minor * (CASE
                WHEN ? IS NULL THEN (CASE WHEN rev.id IS NULL THEN 1 ELSE 0 END)
                ELSE ((CASE WHEN a.application_date <= ? THEN 1 ELSE 0 END) - (CASE WHEN rev.date IS NOT NULL AND rev.date <= ? THEN 1 ELSE 0 END))
              END)), 0) AS n
         FROM supplier_prepayment_application a
         LEFT JOIN journal_entry rev ON rev.workspace_id = a.workspace_id AND rev.reverses_entry_id = a.entry_id AND rev.status = 'posted'
        WHERE a.workspace_id = ? AND a.vendor_bill_id = ?`,
    )
    .get(asOf ?? null, asOf ?? null, asOf ?? null, ctx.workspaceId, vendorBillId) as { n: number };
  return row.n;
}

export interface OpenPrepayment {
  readonly supplierPrepaymentId: string;
  readonly date: string;
  readonly openMinor: number;
  readonly currency: string;
  readonly purchaseOrderId: string | null;
}

/** The Anzahlungen to one supplier that still stand open, the oldest first. Contacts merged into one are one supplier. */
export function openPrepaymentsOfVendor(ctx: WorkspaceContext, contactId: string): OpenPrepayment[] {
  const identity = mergeIdentityRows(ctx, resolveContactRef(ctx, contactId)?.id ?? contactId);
  const rows = ctx.store.db
    .prepare("SELECT * FROM supplier_prepayment WHERE workspace_id = ? AND status = 'posted' AND contact_id IN (SELECT value FROM json_each(?)) ORDER BY prepayment_date, rowid")
    .all(ctx.workspaceId, JSON.stringify(identity)) as PrepaymentRow[];
  return rows
    .map((row) => ({
      supplierPrepaymentId: row.id,
      date: row.prepayment_date,
      openMinor: row.amount_minor - liveSum(ctx, 'supplier_prepayment_application', row.id) - liveSum(ctx, 'supplier_prepayment_refund', row.id),
      currency: row.currency,
      purchaseOrderId: row.purchase_order_id,
    }))
    .filter((p) => p.openMinor > 0);
}

function view(ctx: WorkspaceContext, row: PrepaymentRow): Record<string, unknown> {
  const party = resolveContactRef(ctx, row.contact_id);
  const applied = liveSum(ctx, 'supplier_prepayment_application', row.id);
  const refunded = liveSum(ctx, 'supplier_prepayment_refund', row.id);
  const applications = ctx.store.db
    .prepare('SELECT id, vendor_bill_id, amount_minor, application_date, entry_id FROM supplier_prepayment_application WHERE workspace_id = ? AND prepayment_id = ? ORDER BY application_date, rowid')
    .all(ctx.workspaceId, row.id) as { id: string; vendor_bill_id: string; amount_minor: number; application_date: string; entry_id: string }[];
  return {
    id: row.id,
    vendorId: party?.id ?? row.contact_id,
    vendorName: party?.name ?? null,
    date: row.prepayment_date,
    amountMinor: row.amount_minor,
    currency: row.currency,
    purchaseOrderId: row.purchase_order_id,
    text: row.text,
    status: row.status,
    appliedMinor: applied,
    refundedMinor: refunded,
    openMinor: row.status === 'posted' ? row.amount_minor - applied - refunded : 0,
    entryId: row.entry_id,
    reversalEntryId: row.reversal_entry_id,
    applications: applications.map((a) => ({ id: a.id, vendorBillId: a.vendor_bill_id, amountMinor: a.amount_minor, date: a.application_date, entryId: a.entry_id })),
  };
}

function accountRow(ctx: WorkspaceContext, id: string): { id: string; number: string; type: string; archived: number } | undefined {
  return ctx.store.db
    .prepare('SELECT id, number, type, archived FROM account WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as { id: string; number: string; type: string; archived: number } | undefined;
}

function bankLedger(ctx: WorkspaceContext, id: string): { id: string; number: string } | Result {
  const bank = accountRow(ctx, id);
  if (bank === undefined || bank.archived === 1) return err('needs_bank_account', { field: 'bankAccountId', reason: bank === undefined ? 'unknown' : 'archived' });
  if (bank.type !== 'asset' || [PAYABLE_ACCOUNT, ROLE_ACCOUNT_NUMBER.inputVat, ROLE_ACCOUNT_NUMBER.inputVatInvestment].includes(bank.number)) {
    return err('needs_bank_account', { field: 'bankAccountId', reason: 'not_a_bank_account', accountNumber: bank.number });
  }
  return bank;
}

function prepaymentAccount(ctx: WorkspaceContext): { id: string; number: string } | Result {
  const number = String(getSetting<string>(ctx, 'bank.anzahlung_supplier_account') ?? '1190');
  const row = ctx.store.db
    .prepare('SELECT id, number, archived FROM account WHERE workspace_id = ? AND number = ?')
    .get(ctx.workspaceId, number) as { id: string; number: string; archived: number } | undefined;
  if (row === undefined || row.archived === 1) return err('needs_anzahlung_account', { number, reason: row === undefined ? 'missing' : 'archived' });
  return row;
}

function payableId(ctx: WorkspaceContext): string | Result {
  const row = ctx.store.db
    .prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?')
    .get(ctx.workspaceId, PAYABLE_ACCOUNT) as { id: string } | undefined;
  return row?.id ?? err('needs_account', { role: 'payable', number: PAYABLE_ACCOUNT, reason: 'missing' });
}

// --- create ------------------------------------------------------------------------------------------------

export interface CreateSupplierPrepaymentInput {
  vendorId: string;
  amountMinor: number;
  date: string;
  /** The LEDGER bank account the money left (1020, say). */
  bankAccountId: string;
  purchaseOrderId?: string;
  text?: string;
  idempotencyKey: string;
}

export function createSupplierPrepayment(ctx: WorkspaceContext, input: CreateSupplierPrepaymentInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.vendorId, 'vendorId') ??
    requireDate(input.date, 'date') ??
    requireString(input.bankAccountId, 'bankAccountId') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalText(input.text, 'text');
  if (guard) return guard;
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) return err('invalid_input', { field: 'amountMinor', reason: 'a positive amount in minor units' });
  const scopedKey = JSON.stringify(['create_supplier_prepayment', input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'create_supplier_prepayment');
  if (replayed !== undefined) return replayed;

  const vendor = resolveContactRef(ctx, input.vendorId);
  if (vendor === undefined || vendor === null) return err('not_found', { field: 'vendorId', vendorId: input.vendorId });
  const role = ctx.store.db.prepare('SELECT party_role FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, vendor.id) as { party_role: string } | undefined;
  if (role === undefined || (role.party_role !== 'vendor' && role.party_role !== 'both')) return err('needs_vendor', { vendorId: vendor.id });
  if (input.purchaseOrderId !== undefined) {
    const po = ctx.store.db.prepare('SELECT 1 AS p FROM purchase_order WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.purchaseOrderId);
    if (po === undefined) return err('not_found', { field: 'purchaseOrderId', purchaseOrderId: input.purchaseOrderId });
  } else if (getSetting<string>(ctx, 'bills.prepayment_required_link') === 'order') {
    return err('invalid_input', { field: 'purchaseOrderId', reason: 'bills.prepayment_required_link = order: an Anzahlung names its purchase order' });
  }
  const bank = bankLedger(ctx, input.bankAccountId);
  if ('ok' in bank) return bank;
  const account = prepaymentAccount(ctx);
  if ('ok' in account) return account;
  const currency = baseCurrencyOf(ctx);

  return guarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'create_supplier_prepayment', () => {
      const posted = postEntry(ctx, {
        date: input.date,
        source: PURCHASE_SOURCE,
        description: `Anzahlung an ${vendor.name}${input.text ? `: ${input.text.trim()}` : ''}`,
        idempotencyKey: `supplier-prepayment-${ctx.ids.next('spk')}`,
        lines: [
          { account: account.id, debit: input.amountMinor },
          { account: bank.id, credit: input.amountMinor },
        ],
      });
      if (!posted.ok) throw new PrepaymentAbort(posted);
      const id = ctx.ids.next('sprep');
      ctx.store.db
        .prepare(
          `INSERT INTO supplier_prepayment (id, workspace_id, contact_id, prepayment_date, amount_minor, currency, prepayment_account_id,
             bank_account_id, purchase_order_id, text, status, entry_id, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'posted', ?, ?, ?)`,
        )
        .run(id, ctx.workspaceId, vendor.id, input.date, input.amountMinor, currency, account.id, bank.id, input.purchaseOrderId ?? null, input.text?.trim() || null, posted.entryId, ctx.actor, ctx.clock.now());
      ctx.audit.record({ entityKind: 'supplier_prepayment', entityId: id, action: 'create', actor: ctx.actor, at: ctx.clock.now() });
      return ok({ supplierPrepaymentId: id, entryId: posted.entryId, supplierPrepayment: view(ctx, readRow(ctx, id) as PrepaymentRow) });
    }),
  );
}

// --- apply -------------------------------------------------------------------------------------------------

export function applySupplierPrepayment(
  ctx: WorkspaceContext,
  input: { supplierPrepaymentId: string; vendorBillId: string; amountMinor: number; date?: string; idempotencyKey: string },
): Result {
  const capable = ctx.capabilities.assert('pay');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.supplierPrepaymentId, 'supplierPrepaymentId') ??
    requireString(input.vendorBillId, 'vendorBillId') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalDate(input.date, 'date');
  if (guard) return guard;
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) return err('invalid_input', { field: 'amountMinor' });
  const scopedKey = JSON.stringify(['apply_supplier_prepayment', input.supplierPrepaymentId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'apply_supplier_prepayment');
  if (replayed !== undefined) return replayed;
  const row = readRow(ctx, input.supplierPrepaymentId);
  if (row === undefined) return err('not_found', { supplierPrepaymentId: input.supplierPrepaymentId });
  if (row.status !== 'posted') return err('invalid_input', { field: 'supplierPrepaymentId', reason: 'void' });
  const bill = readVendorBillRow(ctx, input.vendorBillId);
  if (bill === undefined) return err('not_found', { vendorBillId: input.vendorBillId });
  if (bill.status !== 'posted') return err('invalid_input', { field: 'vendorBillId', reason: 'not_posted' });
  const identity = mergeIdentityRows(ctx, resolveContactRef(ctx, row.contact_id)?.id ?? row.contact_id);
  if (!identity.includes(bill.contact_id)) return err('invalid_input', { field: 'vendorBillId', reason: 'another supplier\'s bill' });
  if (bill.currency !== row.currency) return err('invalid_input', { field: 'vendorBillId', reason: 'another currency' });
  const live = ctx.store.db
    .prepare(
      `SELECT pb.id FROM payment_batch_item pbi JOIN payment_batch pb ON pb.id = pbi.batch_id AND pb.workspace_id = pbi.workspace_id
        WHERE pbi.workspace_id = ? AND pbi.vendor_bill_id = ? AND pb.status IN ('draft', 'generated') LIMIT 1`,
    )
    .get(ctx.workspaceId, bill.id) as { id: string } | undefined;
  if (live !== undefined) return err('in_payment_run', { vendorBillId: bill.id, batchId: live.id, hint: 'the run already pays this bill: take it out of the run first' });
  const billOpen = bill.payable_minor - settledOnVendorBill(ctx, bill.id);
  const open = row.amount_minor - liveSum(ctx, 'supplier_prepayment_application', row.id) - liveSum(ctx, 'supplier_prepayment_refund', row.id);
  if (input.amountMinor > billOpen) return err('invalid_input', { field: 'amountMinor', reason: 'above the bill\'s open amount', openMinor: billOpen });
  if (input.amountMinor > open) return err('invalid_input', { field: 'amountMinor', reason: 'above the Anzahlung\'s open amount', openMinor: open });
  const date = input.date ?? bookToday(ctx);
  const payable = payableId(ctx);
  if (typeof payable !== 'string') return payable;

  return guarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'apply_supplier_prepayment', () => {
      const posted = postEntry(ctx, {
        date,
        source: PURCHASE_SOURCE,
        ...(bill.vendor_reference !== null ? { ref: bill.vendor_reference } : {}),
        description: `Verrechnung Anzahlung mit Kreditorenrechnung ${bill.vendor_reference ?? bill.id}`,
        idempotencyKey: `supplier-prepayment-apply-${ctx.ids.next('spk')}`,
        lines: [
          { account: payable, debit: input.amountMinor },
          { account: row.prepayment_account_id, credit: input.amountMinor },
        ],
      });
      if (!posted.ok) throw new PrepaymentAbort(posted);
      const id = ctx.ids.next('spapp');
      ctx.store.db
        .prepare(
          `INSERT INTO supplier_prepayment_application (id, workspace_id, prepayment_id, vendor_bill_id, amount_minor, application_date, entry_id, actor, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, ctx.workspaceId, row.id, bill.id, input.amountMinor, date, posted.entryId, ctx.actor, ctx.clock.now());
      ctx.audit.record({ entityKind: 'vendor_bill', entityId: bill.id, action: 'prepayment_applied', actor: ctx.actor, at: ctx.clock.now() });
      return ok({ supplierPrepaymentId: row.id, applicationId: id, entryId: posted.entryId, supplierPrepayment: view(ctx, readRow(ctx, row.id) as PrepaymentRow), vendorBill: vendorBillEcho(ctx, bill.id) });
    }),
  );
}

// --- refund ------------------------------------------------------------------------------------------------

export function refundSupplierPrepayment(
  ctx: WorkspaceContext,
  input: { supplierPrepaymentId: string; amountMinor: number; bankAccountId: string; date: string; idempotencyKey: string },
): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.supplierPrepaymentId, 'supplierPrepaymentId') ??
    requireString(input.bankAccountId, 'bankAccountId') ??
    requireDate(input.date, 'date') ??
    requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) return err('invalid_input', { field: 'amountMinor' });
  const scopedKey = JSON.stringify(['refund_supplier_prepayment', input.supplierPrepaymentId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'refund_supplier_prepayment');
  if (replayed !== undefined) return replayed;
  const row = readRow(ctx, input.supplierPrepaymentId);
  if (row === undefined) return err('not_found', { supplierPrepaymentId: input.supplierPrepaymentId });
  if (row.status !== 'posted') return err('invalid_input', { field: 'supplierPrepaymentId', reason: 'void' });
  const open = row.amount_minor - liveSum(ctx, 'supplier_prepayment_application', row.id) - liveSum(ctx, 'supplier_prepayment_refund', row.id);
  if (input.amountMinor > open) return err('invalid_input', { field: 'amountMinor', reason: 'above the Anzahlung\'s open amount', openMinor: open });
  const bank = bankLedger(ctx, input.bankAccountId);
  if ('ok' in bank) return bank;

  return guarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'refund_supplier_prepayment', () => {
      const posted = postEntry(ctx, {
        date: input.date,
        source: PURCHASE_SOURCE,
        description: `Rückzahlung Anzahlung ${row.id}`,
        idempotencyKey: `supplier-prepayment-refund-${ctx.ids.next('spk')}`,
        lines: [
          { account: bank.id, debit: input.amountMinor },
          { account: row.prepayment_account_id, credit: input.amountMinor },
        ],
      });
      if (!posted.ok) throw new PrepaymentAbort(posted);
      const id = ctx.ids.next('spref');
      ctx.store.db
        .prepare(
          `INSERT INTO supplier_prepayment_refund (id, workspace_id, prepayment_id, amount_minor, refund_date, entry_id, actor, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, ctx.workspaceId, row.id, input.amountMinor, input.date, posted.entryId, ctx.actor, ctx.clock.now());
      ctx.audit.record({ entityKind: 'supplier_prepayment', entityId: row.id, action: 'refund', actor: ctx.actor, at: ctx.clock.now() });
      return ok({ supplierPrepaymentId: row.id, refundId: id, entryId: posted.entryId, supplierPrepayment: view(ctx, readRow(ctx, row.id) as PrepaymentRow) });
    }),
  );
}

// --- void --------------------------------------------------------------------------------------------------

export function voidSupplierPrepayment(ctx: WorkspaceContext, input: { supplierPrepaymentId: string; date?: string; idempotencyKey: string }): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard = requireString(input.supplierPrepaymentId, 'supplierPrepaymentId') ?? requireString(input.idempotencyKey, 'idempotencyKey') ?? optionalDate(input.date, 'date');
  if (guard) return guard;
  const scopedKey = JSON.stringify(['void_supplier_prepayment', input.supplierPrepaymentId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'void_supplier_prepayment');
  if (replayed !== undefined) return replayed;
  const row = readRow(ctx, input.supplierPrepaymentId);
  if (row === undefined) return err('not_found', { supplierPrepaymentId: input.supplierPrepaymentId });
  if (row.status === 'void') return err('already_void', { supplierPrepaymentId: row.id });
  if (liveSum(ctx, 'supplier_prepayment_application', row.id) > 0 || liveSum(ctx, 'supplier_prepayment_refund', row.id) > 0) {
    return err('already_settled', { supplierPrepaymentId: row.id, hint: 'reverse the set-off or the refund entry first' });
  }
  const date = input.date ?? bookToday(ctx);
  return guarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'void_supplier_prepayment', () => {
      const reversed = reverseOwnedEntry(ctx, { entryId: row.entry_id, date, idempotencyKey: JSON.stringify(['supplier_prepayment_reversal', row.id]) }, SUPPLIER_PREPAYMENT_REVERSAL_OWNER);
      if (!reversed.ok) throw new PrepaymentAbort(reversed);
      ctx.store.db
        .prepare("UPDATE supplier_prepayment SET status = 'void', reversal_entry_id = ?, void_date = ? WHERE workspace_id = ? AND id = ?")
        .run(reversed.reversalId, date, ctx.workspaceId, row.id);
      ctx.audit.record({ entityKind: 'supplier_prepayment', entityId: row.id, action: 'reverse', actor: ctx.actor, at: ctx.clock.now() });
      return ok({ supplierPrepaymentId: row.id, reversalEntryId: reversed.reversalId, supplierPrepayment: view(ctx, readRow(ctx, row.id) as PrepaymentRow) });
    }),
  );
}

export function listSupplierPrepayments(ctx: WorkspaceContext, input: { vendorId?: string; openOnly?: boolean } = {}): Result {
  const clauses = ['workspace_id = ?'];
  const params: string[] = [ctx.workspaceId];
  if (input.vendorId !== undefined) {
    const identity = mergeIdentityRows(ctx, resolveContactRef(ctx, input.vendorId)?.id ?? input.vendorId);
    clauses.push(`contact_id IN (${identity.map(() => '?').join(', ')})`);
    params.push(...identity);
  }
  const rows = ctx.store.db
    .prepare(`SELECT * FROM supplier_prepayment WHERE ${clauses.join(' AND ')} ORDER BY prepayment_date DESC, rowid DESC LIMIT 1000`)
    .all(...params) as PrepaymentRow[];
  let items = rows.map((r) => view(ctx, r));
  if (input.openOnly === true) items = items.filter((p) => (p.openMinor as number) > 0);
  return ok({ prepayments: items, total: items.length, openMinor: items.reduce((n, p) => n + (p.openMinor as number), 0) });
}
