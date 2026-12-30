/**
 * D237 (area 07 Kreditoren und Zahlungen), US-A17.14: correct a POSTED vendor bill without a storno.
 *
 *  - `reclassifyVendorBill` (kr-use-reclass) moves a posted bill, even a paid one, to another expense account or
 *    cost centre with ONE reclassification entry in the open period. Kreditoren and Vorsteuer are untouched, and
 *    the VAT code never changes here (the reclass lines carry no tax code, so A07 reads nothing new).
 *  - `correctVendorBillVat` (kr-use-vat-correct) corrects the VAT code of a posted, even paid, bill with ONE
 *    correction entry on Vorsteuer and expense in the open period (the Vorsteuer correction lands in the period
 *    of the correction, never in a filed one). Kreditoren is untouched: a code whose figures change what the
 *    supplier is owed (a Bezugsteuer code on a domestic bill, say) is refused, because that is a different bill.
 *  - `getVendorBillHistory` (kr-head-history) reads the bill's chronicle.
 *
 * WHY A SIDE TABLE AND NOT AN UPDATE: `vendor_bill_no_accounting_update` freezes every accounting column of a
 * posted bill, and that freeze is the point (an issued document is frozen). A correction is therefore its own
 * append-only row naming its own balanced entry, and the bill's EFFECTIVE coding is the bill row overlaid with
 * its latest correction (`effectiveBillCoding`). The reads show both.
 *
 * HOW THE LINES ARE BUILT: from the LEDGER, never re-derived from today's settings. The bill's footprint is the
 * sum of every line its entries (the posting and each correction) put on accounts other than 2000, grouped by
 * account, cost centre and tax code. A VAT correction reverses that footprint and books the new code's legs on the
 * same gross; A02's post-boundary gate recomputes every tagged leg, so a correction can never move tax its legs do
 * not book. A void reverses the posting AND every correction (`voidVendorBill`), so a corrected bill voids to zero.
 *
 * Money path: append-only (both tables are trigger-frozen), idempotent per call (`rememberIdempotent` under a
 * scoped key, and one correction row per entry), §H-TENANT on every query.
 */
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString, optionalDate, optionalText } from '../ledger/inputGuards.js';
import { postEntry, statesConversionBasis } from '../ledger/postEntry.js';
import type { LineInput } from '../ledger/postEntry.js';
import { buildVatLines, computeLineTax } from '../vat/applyVat.js';
import { refuseVatOutsideDuty } from '../vat/outsideDuty.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { ROLE_ACCOUNT_NUMBER } from '../payments/accounts.js';
import { readVendorBillRow, vendorBillEcho } from './reads.js';
import type { VendorBillRow } from './reads.js';
import { isVendorBillTaxKind } from './enums.js';
import { bookToday } from '../time/day.js';

const PURCHASE_SOURCE = 'purchase';
const PAYABLE_ACCOUNT = '2000';

export interface VendorBillCorrectionRow {
  id: string;
  workspace_id: string;
  vendor_bill_id: string;
  kind: 'reclass' | 'vat';
  entry_id: string;
  old_expense_account_id: string;
  new_expense_account_id: string;
  old_cost_center_id: string | null;
  new_cost_center_id: string | null;
  old_tax_code: string | null;
  new_tax_code: string | null;
  new_net_minor: number;
  new_tax_minor: number;
  new_base_net_minor: number | null;
  new_base_tax_minor: number | null;
  reason: string | null;
  actor: string;
  at: string;
}

/** Every correction of one bill, oldest first. §H-TENANT. */
export function correctionsOf(ctx: WorkspaceContext, vendorBillId: string): VendorBillCorrectionRow[] {
  return ctx.store.db
    .prepare('SELECT * FROM vendor_bill_correction WHERE workspace_id = ? AND vendor_bill_id = ? ORDER BY at, rowid')
    .all(ctx.workspaceId, vendorBillId) as VendorBillCorrectionRow[];
}

export interface EffectiveBillCoding {
  expenseAccountId: string;
  costCenterId: string | null;
  taxCode: string | null;
  netMinor: number;
  taxAmountMinor: number;
  baseNetMinor: number | null;
  baseTaxMinor: number | null;
  corrected: boolean;
}

/** The bill row overlaid with its latest correction: what the bill is booked as NOW. */
export function effectiveBillCoding(ctx: WorkspaceContext, bill: VendorBillRow): EffectiveBillCoding {
  const rows = bill.status === 'draft' ? [] : correctionsOf(ctx, bill.id);
  const last = rows.at(-1);
  if (last === undefined) {
    return {
      expenseAccountId: bill.expense_account_id,
      costCenterId: bill.cost_center_id,
      taxCode: bill.tax_code,
      netMinor: bill.net_minor,
      taxAmountMinor: bill.tax_amount_minor,
      baseNetMinor: bill.base_net_minor,
      baseTaxMinor: bill.base_tax_minor,
      corrected: false,
    };
  }
  return {
    expenseAccountId: last.new_expense_account_id,
    costCenterId: last.new_cost_center_id,
    taxCode: last.new_tax_code,
    netMinor: last.new_net_minor,
    taxAmountMinor: last.new_tax_minor,
    baseNetMinor: last.new_base_net_minor,
    baseTaxMinor: last.new_base_tax_minor,
    corrected: true,
  };
}

/** The entries a void must reverse beside the posting: every correction's entry, newest first. */
export function correctionEntryIds(ctx: WorkspaceContext, vendorBillId: string): string[] {
  return correctionsOf(ctx, vendorBillId).map((r) => r.entry_id).reverse();
}

interface FootprintRow {
  account: string;
  costCenter: string | null;
  taxCode: string | null;
  /** Signed, in the bill's currency: debit positive. */
  netMinor: number;
  /** Signed tax amount on a tagged line, in the bill's currency. */
  taxMinor: number;
  supplyDate: string | null;
}

function payableAccountId(ctx: WorkspaceContext): string | null {
  const row = ctx.store.db
    .prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?')
    .get(ctx.workspaceId, PAYABLE_ACCOUNT) as { id: string } | undefined;
  return row?.id ?? null;
}

/** The bill's non-2000 footprint over its posting and its corrections, in the bill's currency. */
function footprint(ctx: WorkspaceContext, bill: VendorBillRow, payableId: string): FootprintRow[] {
  const entryIds = [bill.entry_id as string, ...correctionsOf(ctx, bill.id).map((r) => r.entry_id)];
  const rows = ctx.store.db
    .prepare(
      `SELECT l.account_id AS account, l.cost_center_id AS cc, l.tax_code AS code, l.supply_date AS sd,
              SUM(l.debit_minor - l.credit_minor) AS net, SUM(COALESCE(l.tax_amount_minor, 0)) AS tax
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND l.entry_id IN (${entryIds.map(() => '?').join(', ')}) AND l.account_id <> ?
        GROUP BY l.account_id, l.cost_center_id, l.tax_code, l.supply_date`,
    )
    .all(ctx.workspaceId, ...entryIds, payableId) as {
    account: string;
    cc: string | null;
    code: string | null;
    sd: string | null;
    net: number;
    tax: number;
  }[];
  return rows
    .filter((r) => r.net !== 0)
    .map((r) => ({ account: r.account, costCenter: r.cc, taxCode: r.code, netMinor: r.net, taxMinor: r.tax, supplyDate: r.sd }));
}

function reversedLines(rows: readonly FootprintRow[]): LineInput[] {
  return rows.map((r) => {
    const amount = Math.abs(r.netMinor);
    const line: LineInput = r.netMinor > 0 ? { account: r.account, credit: amount } : { account: r.account, debit: amount };
    if (r.costCenter !== null) line.costCenter = r.costCenter;
    if (r.taxCode !== null) {
      line.taxCode = r.taxCode;
      line.taxAmount = Math.abs(r.taxMinor);
      if (r.supplyDate !== null) line.supplyDate = r.supplyDate;
    }
    return line;
  });
}

function baseMovement(ctx: WorkspaceContext, entryIds: readonly string[], accountNumbers: readonly string[]): number {
  if (entryIds.length === 0) return 0;
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS net
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
        WHERE e.workspace_id = ? AND a.workspace_id = e.workspace_id
          AND l.entry_id IN (${entryIds.map(() => '?').join(', ')}) AND a.number IN (${accountNumbers.map(() => '?').join(', ')})`,
    )
    .get(ctx.workspaceId, ...entryIds, ...accountNumbers) as { net: number };
  return row.net;
}

class CorrectionAbort extends Error {
  constructor(readonly result: Result) {
    super('vendor_bill_correction_abort');
  }
}

function guarded(body: () => Result): Result {
  try {
    return body();
  } catch (e) {
    if (e instanceof CorrectionAbort) return e.result;
    throw e;
  }
}

/** The shared preconditions: a posted, native, live bill with its posting entry. */
function correctableBill(ctx: WorkspaceContext, vendorBillId: string): VendorBillRow | Result {
  const bill = readVendorBillRow(ctx, vendorBillId);
  if (bill === undefined) return err('not_found', { vendorBillId });
  if (bill.status === 'void') return err('already_void', { vendorBillId: bill.id });
  if (bill.status !== 'posted') {
    return err('not_posted', { vendorBillId: bill.id, hint: 'a draft is changed with update_vendor_bill_draft' });
  }
  // D237 (kr-line-retention): a released retention carries no cost or VAT to correct, and a bill withholding one
  // splits its payable across two accounts, which a footprint correction does not model yet (an open point).
  const retention = ctx.store.db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM bill_retention_release WHERE workspace_id = ? AND release_bill_id = ?) AS released,
              (SELECT COUNT(*) FROM bill_retention WHERE workspace_id = ? AND vendor_bill_id = ?) AS withholds`,
    )
    .get(ctx.workspaceId, bill.id, ctx.workspaceId, bill.id) as { released: number; withholds: number };
  if (retention.released > 0) return err('unsupported', { vendorBillId: bill.id, reason: 'retention_release', hint: 'a released retention is undone by voiding it' });
  if (retention.withholds > 0) return err('unsupported', { vendorBillId: bill.id, reason: 'bill_with_retention', hint: 'a bill with a retention is corrected by a void and a new bill' });
  // A45: a bill with lines moves several accounts and codes; a correction of one line is an open point (D237).
  const lineCount = ctx.store.db.prepare('SELECT COUNT(*) AS n FROM vendor_bill_line WHERE workspace_id = ? AND vendor_bill_id = ?').get(ctx.workspaceId, bill.id) as { n: number };
  if (lineCount.n > 1) {
    return err('unsupported', { vendorBillId: bill.id, reason: 'bill_with_lines', hint: 'a bill with several lines is corrected by a void and a new bill until line corrections exist' });
  }
  if (bill.origin === 'migrated' || bill.entry_id === null) {
    return err('migrated_no_entry', {
      vendorBillId: bill.id,
      hint: 'a carried-forward bill posted nothing in TILL, so there is no booking to correct; its opening line is A04\'s',
    });
  }
  return bill;
}

function readAccountRow(ctx: WorkspaceContext, id: string): { id: string; number: string; archived: number; type: string } | undefined {
  return ctx.store.db
    .prepare('SELECT id, number, archived, type FROM account WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as { id: string; number: string; archived: number; type: string } | undefined;
}

function postCorrection(
  ctx: WorkspaceContext,
  bill: VendorBillRow,
  date: string,
  description: string,
  lines: LineInput[],
): { entryId: string } {
  const base = baseCurrencyOf(ctx);
  const foreign = statesConversionBasis({ currency: bill.currency, baseCurrency: base }) && bill.fx_rate !== null;
  const posted = postEntry(ctx, {
    date,
    source: PURCHASE_SOURCE,
    ...(bill.vendor_reference !== null ? { ref: bill.vendor_reference } : {}),
    description,
    idempotencyKey: `vendor-bill-correction-${bill.id}-${ctx.ids.next('vbc')}`,
    lines,
    // The correction converts at the bill's OWN stored rate, so the Kreditoren side it never touches and the
    // legs it moves are valued alike (A17 §4: the bill date's rate is the bill's).
    ...(foreign ? { currency: bill.currency, fxRate: bill.fx_rate as string } : {}),
  });
  if (!posted.ok) throw new CorrectionAbort(posted);
  return { entryId: posted.entryId };
}

function insertCorrection(
  ctx: WorkspaceContext,
  bill: VendorBillRow,
  kind: 'reclass' | 'vat',
  entryId: string,
  before: EffectiveBillCoding,
  after: Omit<EffectiveBillCoding, 'corrected'>,
  reason: string | null,
): string {
  const id = ctx.ids.next('vbcor');
  ctx.store.db
    .prepare(
      `INSERT INTO vendor_bill_correction
        (id, workspace_id, vendor_bill_id, kind, entry_id, old_expense_account_id, new_expense_account_id,
         old_cost_center_id, new_cost_center_id, old_tax_code, new_tax_code, new_net_minor, new_tax_minor,
         new_base_net_minor, new_base_tax_minor, reason, actor, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      ctx.workspaceId,
      bill.id,
      kind,
      entryId,
      before.expenseAccountId,
      after.expenseAccountId,
      before.costCenterId,
      after.costCenterId,
      before.taxCode,
      after.taxCode,
      after.netMinor,
      after.taxAmountMinor,
      after.baseNetMinor,
      after.baseTaxMinor,
      reason,
      ctx.actor,
      ctx.clock.now(),
    );
  return id;
}

// --- reclassify --------------------------------------------------------------------------------------------

export interface ReclassifyVendorBillInput {
  vendorBillId: string;
  /** The new expense account; absent keeps the current one. */
  expenseAccountId?: string;
  /** The new cost centre; null clears it; absent keeps the current one. */
  costCenterId?: string | null;
  /** The correction's booking date; default today. A closed period refuses (`period_locked`). */
  date?: string;
  reason?: string;
  idempotencyKey: string;
}

export function reclassifyVendorBill(ctx: WorkspaceContext, input: ReclassifyVendorBillInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.vendorBillId, 'vendorBillId') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalDate(input.date, 'date') ??
    optionalText(input.reason, 'reason');
  if (guard) return guard;
  if (input.expenseAccountId !== undefined && (typeof input.expenseAccountId !== 'string' || input.expenseAccountId === '')) {
    return err('invalid_input', { field: 'expenseAccountId' });
  }
  if (input.costCenterId !== undefined && input.costCenterId !== null && (typeof input.costCenterId !== 'string' || input.costCenterId === '')) {
    return err('invalid_input', { field: 'costCenterId' });
  }
  if ((input as { projectId?: unknown }).projectId !== undefined) {
    return err('invalid_input', {
      field: 'projectId',
      reason: 'a posted bill\'s project is read by project costing off the bill itself; move it with a new bill until the costing seam reads corrections',
    });
  }

  const scopedKey = JSON.stringify(['reclassify_vendor_bill', input.vendorBillId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'reclassify_vendor_bill');
  if (replayed !== undefined) return replayed;

  const bill = correctableBill(ctx, input.vendorBillId);
  if ('ok' in bill) return bill;
  const payableId = payableAccountId(ctx);
  if (payableId === null) return err('needs_account', { role: 'payable', number: PAYABLE_ACCOUNT, reason: 'missing' });

  const before = effectiveBillCoding(ctx, bill);
  const newAccountId = input.expenseAccountId ?? before.expenseAccountId;
  const newCostCenter = input.costCenterId === undefined ? before.costCenterId : input.costCenterId;
  if (newAccountId === before.expenseAccountId && newCostCenter === before.costCenterId) {
    return err('invalid_input', { reason: 'nothing_to_change', hint: 'name another expense account or cost centre' });
  }
  const account = readAccountRow(ctx, newAccountId);
  if (account === undefined || account.archived === 1) {
    return err('needs_account', { field: 'expenseAccountId', reason: account === undefined ? 'unknown' : 'archived' });
  }
  const reserved = [PAYABLE_ACCOUNT, ROLE_ACCOUNT_NUMBER.inputVat, ROLE_ACCOUNT_NUMBER.inputVatInvestment, '2200'];
  if (reserved.includes(account.number)) {
    return err('needs_account', { field: 'expenseAccountId', reason: 'reserved_account', accountNumber: account.number });
  }
  if (newCostCenter !== null) {
    const cc = ctx.store.db
      .prepare('SELECT id FROM cost_center WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, newCostCenter);
    if (cc === undefined) return err('not_found', { field: 'costCenterId', costCenterId: newCostCenter });
  }

  // The legs on the current expense account (and cost centre), whatever tax code they carry: they move as
  // they stand, untagged, so A07 reads no new figure and 1170 does not move.
  const moving = footprint(ctx, bill, payableId).filter(
    (r) => r.account === before.expenseAccountId && r.costCenter === before.costCenterId,
  );
  const amount = moving.reduce((n, r) => n + r.netMinor, 0);
  if (amount === 0) return err('nothing_to_move', { vendorBillId: bill.id, accountId: before.expenseAccountId });
  const date = input.date ?? bookToday(ctx);
  const reason = input.reason?.trim() || null;

  return guarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'reclassify_vendor_bill', () => {
      const abs = Math.abs(amount);
      const from: LineInput = amount > 0 ? { account: before.expenseAccountId, credit: abs } : { account: before.expenseAccountId, debit: abs };
      const to: LineInput = amount > 0 ? { account: newAccountId, debit: abs } : { account: newAccountId, credit: abs };
      if (before.costCenterId !== null) from.costCenter = before.costCenterId;
      if (newCostCenter !== null) to.costCenter = newCostCenter;
      const { entryId } = postCorrection(
        ctx,
        bill,
        date,
        `Umbuchung Kreditorenrechnung ${bill.vendor_reference ?? bill.id}${reason !== null ? `: ${reason}` : ''}`,
        [to, from],
      );
      const after = { ...before, expenseAccountId: newAccountId, costCenterId: newCostCenter };
      const correctionId = insertCorrection(ctx, bill, 'reclass', entryId, before, after, reason);
      ctx.audit.record({ entityKind: 'vendor_bill', entityId: bill.id, action: 'reclassify', actor: ctx.actor, at: ctx.clock.now() });
      return ok({
        vendorBillId: bill.id,
        correctionId,
        entryId,
        movedMinor: abs,
        currency: bill.currency,
        before: { expenseAccountId: before.expenseAccountId, costCenterId: before.costCenterId },
        after: { expenseAccountId: newAccountId, costCenterId: newCostCenter },
        vendorBill: vendorBillEcho(ctx, bill.id),
      });
    }),
  );
}

// --- the VAT code ------------------------------------------------------------------------------------------

export interface CorrectVendorBillVatInput {
  vendorBillId: string;
  /** The right code: an input-side code, or `none` for "keine MWST". */
  taxCode: string;
  date?: string;
  reason?: string;
  idempotencyKey: string;
}

export function correctVendorBillVat(ctx: WorkspaceContext, input: CorrectVendorBillVatInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.vendorBillId, 'vendorBillId') ??
    requireString(input.taxCode, 'taxCode') ??
    requireString(input.idempotencyKey, 'idempotencyKey') ??
    optionalDate(input.date, 'date') ??
    optionalText(input.reason, 'reason');
  if (guard) return guard;

  const scopedKey = JSON.stringify(['correct_vendor_bill_vat', input.vendorBillId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'correct_vendor_bill_vat');
  if (replayed !== undefined) return replayed;

  const bill = correctableBill(ctx, input.vendorBillId);
  if ('ok' in bill) return bill;
  const payableId = payableAccountId(ctx);
  if (payableId === null) return err('needs_account', { role: 'payable', number: PAYABLE_ACCOUNT, reason: 'missing' });

  const before = effectiveBillCoding(ctx, bill);
  const newCode = input.taxCode === 'none' ? 'none' : input.taxCode;
  if ((before.taxCode ?? 'none') === newCode) {
    return err('invalid_input', { field: 'taxCode', reason: 'nothing_to_change', taxCode: newCode });
  }
  const supplyDate = bill.supply_date ?? bill.bill_date;
  const priced = newCode === 'none' ? null : newCode;
  if (priced !== null) {
    // The same side guard a new bill passes: an output (sales) code on a purchase is refused.
    const resolved = computeLineTax(ctx, { amountMinor: 100, amountIsGross: false, taxCode: priced, supplyDate });
    if (!resolved.ok) return resolved;
    if (!isVendorBillTaxKind(resolved.kind as string)) {
      return err('needs_input_tax_code', { taxCode: priced, kind: resolved.kind, hint: 'a vendor bill takes an input-side code (Vorsteuer, Bezugsteuer, Einfuhrsteuer) or none' });
    }
    const undue = refuseVatOutsideDuty(ctx, [{ position: 1, taxCode: priced, day: supplyDate }], { vendorBillId: bill.id }, 'purchase');
    if (undue !== null) return undue;
  }

  // The new legs on the SAME gross the supplier asked for, on the bill's current expense account.
  let newLines;
  try {
    newLines = buildVatLines(ctx, {
      counterAccount: payableId,
      revenueOrExpenseAccount: before.expenseAccountId,
      amountMinor: bill.gross_minor,
      amountIsGross: true,
      taxCode: priced,
      direction: 'input',
      supplyDate,
      ...(before.costCenterId !== null ? { costCenterId: before.costCenterId } : {}),
    });
  } catch (e) {
    return err('vat_build_failed', { reason: e instanceof Error ? e.message : String(e) });
  }
  const newPayable = newLines.filter((l) => l.account === payableId).reduce((n, l) => n + (l.credit ?? 0) - (l.debit ?? 0), 0);
  if (newPayable !== bill.payable_minor) {
    return err('changes_payable', {
      vendorBillId: bill.id,
      payableMinor: bill.payable_minor,
      wouldBeMinor: newPayable,
      hint: 'this code changes what the supplier is owed (a Bezugsteuer or import code, say), so it is a different bill: void it and capture it again',
    });
  }
  const computed = computeLineTax(ctx, { amountMinor: bill.gross_minor, amountIsGross: true, taxCode: priced, supplyDate });
  if (!computed.ok) return computed;
  const date = input.date ?? bookToday(ctx);
  const reason = input.reason?.trim() || null;

  return guarded(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'correct_vendor_bill_vat', () => {
      const lines: LineInput[] = [
        ...reversedLines(footprint(ctx, bill, payableId)),
        ...newLines
          .filter((l) => l.account !== payableId)
          .map((l) => {
            const line: LineInput = { account: l.account };
            if (l.debit !== undefined && l.debit > 0) line.debit = l.debit;
            if (l.credit !== undefined && l.credit > 0) line.credit = l.credit;
            if (l.costCenter !== undefined) line.costCenter = l.costCenter;
            if (l.taxCode !== undefined) line.taxCode = l.taxCode;
            if (l.taxAmount !== undefined) line.taxAmount = l.taxAmount;
            if (l.supplyDate !== undefined) line.supplyDate = l.supplyDate;
            return line;
          }),
      ];
      const { entryId } = postCorrection(
        ctx,
        bill,
        date,
        `MWST-Korrektur Kreditorenrechnung ${bill.vendor_reference ?? bill.id}: ${before.taxCode ?? 'none'} auf ${newCode}${reason !== null ? `, ${reason}` : ''}`,
        lines,
      );
      const allEntries = [bill.entry_id as string, ...correctionsOf(ctx, bill.id).map((r) => r.entry_id), entryId];
      const baseTax = Math.abs(baseMovement(ctx, allEntries, [ROLE_ACCOUNT_NUMBER.inputVat, ROLE_ACCOUNT_NUMBER.inputVatInvestment]));
      const baseGross = bill.base_gross_minor ?? bill.gross_minor;
      const after = {
        expenseAccountId: before.expenseAccountId,
        costCenterId: before.costCenterId,
        taxCode: newCode,
        netMinor: computed.netMinor as number,
        taxAmountMinor: computed.taxMinor as number,
        baseNetMinor: baseGross - baseTax,
        baseTaxMinor: baseTax,
      };
      const correctionId = insertCorrection(ctx, bill, 'vat', entryId, before, after, reason);
      ctx.audit.record({ entityKind: 'vendor_bill', entityId: bill.id, action: 'correct_vat', actor: ctx.actor, at: ctx.clock.now() });
      return ok({
        vendorBillId: bill.id,
        correctionId,
        entryId,
        before: { taxCode: before.taxCode, netMinor: before.netMinor, taxAmountMinor: before.taxAmountMinor },
        after: { taxCode: newCode, netMinor: after.netMinor, taxAmountMinor: after.taxAmountMinor },
        vorsteuerDeltaMinor: after.taxAmountMinor - before.taxAmountMinor,
        vendorBill: vendorBillEcho(ctx, bill.id),
      });
    }),
  );
}

// --- the chronicle -----------------------------------------------------------------------------------------

const HISTORY_LABEL: Record<string, string> = {
  create: 'erfasst',
  post: 'gebucht',
  reverse: 'storniert',
  write_off: 'ausgebucht',
  update_draft: 'Entwurf geändert',
  update_reference: 'Referenz korrigiert',
  hold: 'gesperrt',
  release: 'freigegeben',
  reclassify: 'umgebucht',
  correct_vat: 'MWST korrigiert',
  attach_receipt: 'Beleg angehängt',
};

export function getVendorBillHistory(ctx: WorkspaceContext, input: { vendorBillId: string }): Result {
  const guard = requireString(input.vendorBillId, 'vendorBillId');
  if (guard) return guard;
  const bill = readVendorBillRow(ctx, input.vendorBillId);
  if (bill === undefined) return err('not_found', { vendorBillId: input.vendorBillId });

  type Event = { at: string; kind: string; label: string; actor: string | null; detail?: Record<string, unknown> };
  const events: Event[] = [];
  const audit = ctx.store.db
    .prepare("SELECT action, actor, at FROM audit_log WHERE workspace_id = ? AND entity_kind = 'vendor_bill' AND entity_id = ? ORDER BY at, rowid")
    .all(ctx.workspaceId, bill.id) as { action: string; actor: string | null; at: string }[];
  for (const a of audit) events.push({ at: a.at, kind: a.action, label: HISTORY_LABEL[a.action] ?? a.action, actor: a.actor });
  if (!audit.some((a) => a.action === 'create')) {
    events.push({ at: bill.created_at, kind: 'create', label: HISTORY_LABEL.create as string, actor: bill.created_by });
  }
  for (const c of correctionsOf(ctx, bill.id)) {
    const i = events.findIndex((e) => (e.kind === 'reclassify' || e.kind === 'correct_vat') && e.at === c.at && e.detail === undefined);
    const detail =
      c.kind === 'reclass'
        ? { entryId: c.entry_id, fromAccountId: c.old_expense_account_id, toAccountId: c.new_expense_account_id, fromCostCenterId: c.old_cost_center_id, toCostCenterId: c.new_cost_center_id, reason: c.reason }
        : { entryId: c.entry_id, fromTaxCode: c.old_tax_code, toTaxCode: c.new_tax_code, reason: c.reason };
    if (i >= 0) (events[i] as Event).detail = detail;
    else events.push({ at: c.at, kind: c.kind === 'reclass' ? 'reclassify' : 'correct_vat', label: HISTORY_LABEL[c.kind === 'reclass' ? 'reclassify' : 'correct_vat'] as string, actor: c.actor, detail });
  }
  const runs = ctx.store.db
    .prepare(
      `SELECT b.id AS batch_id, b.status, i.amount_minor, i.created_at FROM payment_batch_item i
         JOIN payment_batch b ON b.id = i.batch_id AND b.workspace_id = i.workspace_id
        WHERE i.workspace_id = ? AND i.vendor_bill_id = ? ORDER BY i.created_at`,
    )
    .all(ctx.workspaceId, bill.id) as { batch_id: string; status: string; amount_minor: number; created_at: string }[];
  for (const r of runs) {
    events.push({ at: r.created_at, kind: 'in_run', label: 'im Zahlungslauf', actor: null, detail: { batchId: r.batch_id, batchStatus: r.status, amountMinor: r.amount_minor } });
  }
  const paid = ctx.store.db
    .prepare(
      `SELECT p.id, p.status, p.date, a.amount_minor FROM payment_allocation a
         JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? AND a.target_kind = 'vendor_bill' AND a.target_id = ? ORDER BY p.date`,
    )
    .all(ctx.workspaceId, bill.id) as { id: string; status: string; date: string; amount_minor: number }[];
  for (const p of paid) {
    events.push({ at: p.date, kind: 'paid', label: p.status === 'posted' ? 'bezahlt' : 'Zahlung storniert', actor: null, detail: { paymentId: p.id, amountMinor: p.amount_minor, paymentStatus: p.status } });
  }
  events.sort((x, y) => (x.at < y.at ? -1 : x.at > y.at ? 1 : 0));
  return ok({ vendorBillId: bill.id, status: bill.status, events });
}
