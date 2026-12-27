/**
 * I03, LANDED COST ALLOCATION (Wave 14, cluster I, MONEY PATH): the first-class voucher that collects
 * freight, duty, insurance and handling and capitalises them onto the inventory that incurred them, so
 * OR 960's acquisition-cost figure is complete and the composition of an item's unit cost is provable
 * from primary documents.
 *
 * WHAT THIS FILE MAY AND MAY NOT DO (the I02 / A01 precedent):
 *  - It NEVER writes `stock_movement` itself. Every cost change goes through J02's `inventoryMove` with
 *    the new value-only `landed_cost` type (qty 0, a signed `cost_amount_minor`, a `ref_movement_id`
 *    naming the receipt movement it adjusts). On-hand SUM(qty) is therefore UNCHANGED by a confirm.
 *  - It NEVER posts a journal except through A02 `postEntry`. Confirm posts ONE balanced entry
 *    (Dr inventory control, Cr landed-cost clearing / accrued costs); reverse posts its exact mirror
 *    via `source='reversal'`. No other GL path exists here (P3, §H-LEDGER).
 *
 * THE MONEY-PATH INVARIANTS THIS FILE HOLDS (asserted in `test/procurement/landed-cost.test.mjs`):
 *  (a) IDEMPOTENT ON ROWS. `allocate_confirm` and `reverse` ride `runTx`, so a replay under the same
 *      key returns the stored result and writes NOTHING: no second movement, no second journal.
 *      Independently of the key, the voucher's status machine refuses a second confirm
 *      (`invalid_transition`), so a caller who forgets the key still cannot double-post.
 *  (b) APPEND-ONLY where it counts. The confirm's movements and journal are immutable by their own J02
 *      / A02 triggers. A correction is a REVERSE (compensating negative-cost movements + a reversing
 *      journal), never an edit; the original voucher, movements and journal stay permanently linked.
 *  (c) THE SEAM WORKS END TO END. The sum of the per-target `landed_cost` movement amounts equals the
 *      voucher total, equals the balanced A02 entry, and equals the rise J03 reports in the affected
 *      items' valuation. Confirm reads the entry back and refuses (`posting_verification_failed`) if
 *      it is not the balanced entry it asked for, the A01 acquisition precedent.
 *  (d) §H-PERIOD against the voucher's effective date. Confirm and reverse assert that period is open
 *      before any write, so a sealed year cannot be back-charged.
 *  (e) §H-TENANT on every read and write, including the receipt lines, the movements and the accounts.
 *  (f) ATOMICITY. `runTx` COMMITS-ON-OK: a rejection anywhere (including one J02 or A02 returns several
 *      lines in) THROWS and rolls the whole confirm back. A partially posted allocation is impossible.
 *
 * D236 Einkauf (slice LC, "Bezugskosten that book what they say", asserted in
 * `test/procurement/d236-lc-engine.test.mjs`): deductible Einfuhrsteuer never enters the stock value
 * (`judgeImportVat`, by VAT method era); a foreign voucher needs its rate; the workspace variance account
 * and default split are settings; by weight / by volume refuse without a measure; a draft holds nothing
 * and can be discarded; a receipt reversal takes its landed cost along (`reverseLandedCostsOfReceipt`);
 * source bills are validated against A17; a true-up clears its estimate (setting, off by default).
 */

import type { WorkspaceContext } from '../context.js';
import { cancelRefused } from '../access/secondPerson.js';
import { isPrepaymentInvoice, notPrepaymentInvoice } from '../purchase/setOffCosts.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { isCalendarDate } from '../instance/dates.js';
import { runTx } from '../purchase/poShared.js';
import { inventoryMove } from '../inventory/movement.js';
import { itemBookValueMinor } from '../inventory/valuationPolicy.js';
import { accountStillInUse, INVENTORY_CONTROL_ACCOUNT_SETTING, stockAccountBySetting, stockAccountNumber } from '../inventory/stockAccount.js';
import { askOldWriteDownsFrom } from '../inventory/writedownQuestion.js';
import { readEntry } from '../ledger/reads.js';
import { accountsNamed, cutEnds } from '../accounts/number.js';
import type { NamedAccount } from '../accounts/number.js';
import { getSetting } from '../settings/settings.js';
import { resolveContactRef } from '../sales/contact.js';
import { methodOn } from '../vat/saldoGenerations.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { allocate, hasMeasure, isAllocationMethod, isComponentType } from './landedCostAllocator.js';
import type { AllocationMethod, AllocatorTarget, AllocationPreview } from './landedCostAllocator.js';
import { bookThisYear, bookToday } from '../time/day.js';
import { nextInSeries } from './yearSeries.js';
import { postEventInternalChecked } from '../ledger/postingRules/door.js';

const WRITE_CAP = 'procurement.landed_cost';
const READ_CAP = 'read_master_data';
const SOURCE_DOC_TYPE = 'landed_cost_voucher';

// --- rows and wire shapes ----------------------------------------------------------------------

interface VoucherRow {
  id: string;
  workspace_id: string;
  number: string;
  status: string;
  is_estimated: number;
  currency: string;
  fx_rate: string | null;
  total_cost_minor: number;
  allocation_method: string;
  source_bill_ids: string | null;
  inventory_account_id: string;
  clearing_account_id: string;
  variance_account_id: string | null;
  variance_policy: string | null;
  capitalized_minor: number | null;
  variance_minor: number | null;
  effective_date: string;
  journal_entry_id: string | null;
  reverse_journal_entry_id: string | null;
  notes: string | null;
  created_at: string;
  created_by: string | null;
  allocated_at: string | null;
  allocated_by: string | null;
  reversed_at: string | null;
  reversed_by: string | null;
  reverse_reason: string | null;
  idempotency_key: string | null;
  // D236 (additive columns, NULL on a book written before).
  cancelled_at: string | null;
  cancelled_by: string | null;
  cancel_reason: string | null;
  true_up_of_voucher_id: string | null;
  evv_number: string | null;
  evv_document_id: string | null;
}

interface LineRow {
  id: string;
  voucher_id: string;
  component_type: string;
  description: string | null;
  amount_minor: number;
  amount_base_minor: number;
  vendor_id: string | null;
  tax_code_id: string | null;
  capitalisable_minor: number | null;
  deductible_share_bp: number | null;
  vat_method: string | null;
}

interface TargetRow {
  id: string;
  voucher_id: string;
  goods_receipt_line_id: string;
  item_id: string;
  original_movement_id: string;
  location_id: string;
  base_qty: number;
  base_value_minor: number;
  weight_milli: number | null;
  volume_milli: number | null;
  allocated_minor: number;
  unit_impact_minor: number;
  movement_id: string | null;
  reversal_movement_id: string | null;
}

const VOUCHER_COLUMNS = `id, workspace_id, number, status, is_estimated, currency, fx_rate,
  total_cost_minor, allocation_method, source_bill_ids, inventory_account_id, clearing_account_id,
  variance_account_id, variance_policy, capitalized_minor, variance_minor,
  effective_date, journal_entry_id, reverse_journal_entry_id, notes, created_at, created_by,
  allocated_at, allocated_by, reversed_at, reversed_by, reverse_reason, idempotency_key,
  cancelled_at, cancelled_by, cancel_reason, true_up_of_voucher_id, evv_number, evv_document_id`;

// I03 variance policy (§2 US-I03.6 §H-ENUM), validated at the verb boundary. `expense_excess` (the
// default) writes the non-capitalizable share to the variance account; `strict` refuses a confirm that
// would leave a remainder, forcing the operator to allocate before any stock is issued. The spec also
// names `absorb_remaining`, which is NOT offered here: making the remaining units carry the issued
// units' share would require J03 to fold a cost it deliberately scales by remaining/original, a
// money-path change outside this capability (see the reconcile note). It is refused at create, never
// silently mistreated as one of the two that are honoured.
const VARIANCE_POLICIES: ReadonlySet<string> = new Set(['expense_excess', 'strict']);
const DEFAULT_VARIANCE_POLICY = 'expense_excess';

function readVoucher(ctx: WorkspaceContext, id: string): VoucherRow | undefined {
  return ctx.store.db
    .prepare(`SELECT ${VOUCHER_COLUMNS} FROM landed_cost_voucher WHERE workspace_id = ? AND id = ?`)
    .get(ctx.workspaceId, id) as VoucherRow | undefined;
}

function readLines(ctx: WorkspaceContext, voucherId: string): LineRow[] {
  return ctx.store.db
    .prepare(
      `SELECT id, voucher_id, component_type, description, amount_minor, amount_base_minor, vendor_id,
              tax_code_id, capitalisable_minor, deductible_share_bp, vat_method
         FROM landed_cost_line WHERE workspace_id = ? AND voucher_id = ? ORDER BY created_at, id`,
    )
    .all(ctx.workspaceId, voucherId) as LineRow[];
}

function readTargets(ctx: WorkspaceContext, voucherId: string): TargetRow[] {
  return ctx.store.db
    .prepare(
      `SELECT id, voucher_id, goods_receipt_line_id, item_id, original_movement_id, location_id,
              base_qty, base_value_minor, weight_milli, volume_milli, allocated_minor, unit_impact_minor,
              movement_id, reversal_movement_id
         FROM landed_cost_target WHERE workspace_id = ? AND voucher_id = ? ORDER BY created_at, id`,
    )
    .all(ctx.workspaceId, voucherId) as TargetRow[];
}

function mapVoucher(v: VoucherRow, lines: LineRow[], targets: TargetRow[]): Record<string, unknown> {
  return {
    id: v.id,
    number: v.number,
    status: v.status,
    isEstimated: v.is_estimated === 1,
    currency: v.currency,
    fxRate: v.fx_rate,
    totalCostMinor: v.total_cost_minor,
    allocationMethod: v.allocation_method,
    sourceBillIds: v.source_bill_ids === null ? [] : (JSON.parse(v.source_bill_ids) as string[]),
    inventoryAccountId: v.inventory_account_id,
    clearingAccountId: v.clearing_account_id,
    varianceAccountId: v.variance_account_id,
    variancePolicy: v.variance_policy ?? DEFAULT_VARIANCE_POLICY,
    capitalizedMinor: v.capitalized_minor,
    varianceMinor: v.variance_minor,
    effectiveDate: v.effective_date,
    journalEntryId: v.journal_entry_id,
    reverseJournalEntryId: v.reverse_journal_entry_id,
    notes: v.notes,
    createdAt: v.created_at,
    createdBy: v.created_by,
    allocatedAt: v.allocated_at,
    allocatedBy: v.allocated_by,
    reversedAt: v.reversed_at,
    reversedBy: v.reversed_by,
    reverseReason: v.reverse_reason,
    cancelledAt: v.cancelled_at,
    cancelledBy: v.cancelled_by,
    cancelReason: v.cancel_reason,
    trueUpOfVoucherId: v.true_up_of_voucher_id,
    evvNumber: v.evv_number,
    evvDocumentId: v.evv_document_id,
    lines: lines.map((l) => ({
      id: l.id,
      componentType: l.component_type,
      description: l.description,
      amountMinor: l.amount_minor,
      amountBaseMinor: l.amount_base_minor,
      // The part of `amountMinor` that joins the stock value (original currency): the whole amount on
      // every line but an Einfuhrsteuer line under a Vorsteuerkürzung (D236 ek-lc-import-vat).
      capitalisableMinor: l.capitalisable_minor ?? l.amount_minor,
      deductibleShareBp: l.deductible_share_bp,
      vatMethod: l.vat_method,
      vendorId: l.vendor_id,
      taxCodeId: l.tax_code_id,
    })),
    targets: targets.map((t) => ({
      id: t.id,
      goodsReceiptLineId: t.goods_receipt_line_id,
      itemId: t.item_id,
      originalMovementId: t.original_movement_id,
      locationId: t.location_id,
      baseQty: t.base_qty,
      baseValueMinor: t.base_value_minor,
      weightMilli: t.weight_milli,
      volumeMilli: t.volume_milli,
      allocatedMinor: t.allocated_minor,
      unitImpactMinor: t.unit_impact_minor,
      movementId: t.movement_id,
      reversalMovementId: t.reversal_movement_id,
    })),
  };
}

function voucherPayload(ctx: WorkspaceContext, id: string): Record<string, unknown> {
  const v = readVoucher(ctx, id) as VoucherRow;
  return { voucher: mapVoucher(v, readLines(ctx, id), readTargets(ctx, id)) };
}

// --- helpers -----------------------------------------------------------------------------------

function nextNumber(ctx: WorkspaceContext, now: string): string {
  const year = bookThisYear(ctx, now);
  const prefix = `LC-${year}-`;
  // K0 fix-number-max: the numeric maximum of the sequence part, never the text order (GR-2026-9999 < GR-2026-10000).
  return nextInSeries(ctx, 'landed_cost_voucher', prefix);
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function accountExists(ctx: WorkspaceContext, accountId: string): boolean {
  return (
    ctx.store.db
      .prepare('SELECT id FROM account WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, accountId) !== undefined
  );
}

/**
 * Convert a cost-line amount into workspace base currency. A base-currency voucher (no rate) is the
 * amount itself, verbatim. A foreign voucher multiplies by the FROZEN rate on the voucher, once, so a
 * later rate move never re-prices a filed cost (§H-FX). The rate is a decimal string parsed to an
 * exact fraction, so no float decides a Rappen.
 */
function toBaseMinor(amountMinor: number, fxRate: string | null): number | undefined {
  if (fxRate === null) return amountMinor;
  const m = /^(\d+)(?:\.(\d+))?$/.exec(fxRate.trim());
  if (m === null) return undefined;
  const whole = m[1] as string;
  const frac = m[2] ?? '';
  const scale = 10n ** BigInt(frac.length);
  const rateScaled = BigInt(whole) * scale + (frac === '' ? 0n : BigInt(frac));
  // commercial rounding of amount x rate, half away from zero, exact bigint.
  const num = BigInt(amountMinor) * rateScaled;
  const rounded = (2n * (num < 0n ? -num : num) + scale) / (2n * scale);
  return Number(num < 0n ? -rounded : rounded);
}

// --- D236 guards shared by create and confirm ---------------------------------------------------

/**
 * D236 ek-lc-import-vat (decision e6, N12): may this cost line's Einfuhrsteuer join the stock value?
 *
 * The Einfuhrsteuer the BAZG assesses is Vorsteuer for an importer under the effective method (MWSTG
 * Art. 28 Abs. 1 lit. c), proven by the Veranlagungsverfügung in the importer's name and booked through
 * A05's `import` code, so it NEVER enters the Einstandspreis: capitalising it and reclaiming it would count
 * one franc twice. It is a real cost, and joins the landed cost like the freight, only where no deduction
 * exists: under the Saldo- or Pauschalsteuersatz (Art. 37, A05 already folds the assessed tax into cost
 * there, `applyVat.ts`), for a book not registered for MWST (method `none`), and for the non-deductible
 * part under a Vorsteuerkürzung (Art. 30, mixed use). The guard reads the VAT method ERA that governs the
 * voucher's date (`methodOn`), never today's method, and refuses only the deductible share.
 *
 * A line is Einfuhrsteuer when its type is `import_vat` OR its `taxCodeId` names a tax code of kind
 * `import` (the code that used to be stored and never read). Under the effective method such a line
 * must state `deductibleShareBp` below 10000 (the deducted share in basis points, 0 for a wholly
 * non-deductible use); only `amount × (10000 − bp) / 10000` is capitalised. A line stating no share is
 * taken as fully deductible and refused (`import_vat_not_capitalisable`).
 */
interface ImportVatJudgement {
  isImportVat: boolean;
  /** Original-currency amount that joins the stock value. */
  capitalisableMinor: number;
  deductibleShareBp: number | null;
  vatMethod: string | null;
}

function taxCodeKind(ctx: WorkspaceContext, taxCodeId: string): string | undefined {
  const row = ctx.store.db
    .prepare('SELECT kind FROM tax_code WHERE workspace_id = ? AND (id = ? OR code = ?) LIMIT 1')
    .get(ctx.workspaceId, taxCodeId, taxCodeId) as { kind: string } | undefined;
  return row?.kind;
}

function judgeImportVat(
  ctx: WorkspaceContext,
  effectiveDate: string,
  line: { componentType: string; amountMinor: number; taxCodeId: string | null; deductibleShareBp?: unknown },
): ImportVatJudgement | Result {
  let isImportVat = line.componentType === 'import_vat';
  if (line.taxCodeId !== null) {
    const kind = taxCodeKind(ctx, line.taxCodeId);
    if (kind === undefined) return err('invalid_reference', { field: 'taxCodeId', taxCodeId: line.taxCodeId });
    if (kind === 'import') isImportVat = true;
  }
  if (!isImportVat) return { isImportVat: false, capitalisableMinor: line.amountMinor, deductibleShareBp: null, vatMethod: null };
  const method = methodOn(ctx, effectiveDate).method;
  const bp = line.deductibleShareBp;
  if (bp !== undefined && bp !== null && (typeof bp !== 'number' || !Number.isInteger(bp) || bp < 0 || bp > 10000)) {
    return err('invalid_input', { field: 'deductibleShareBp' });
  }
  if (method === 'effektiv') {
    if (typeof bp !== 'number' || bp >= 10000) {
      return err('import_vat_not_capitalisable', { method, effectiveDate, amountMinor: line.amountMinor, deductibleShareBp: typeof bp === 'number' ? bp : 10000 });
    }
    const capitalisable = Number((BigInt(line.amountMinor) * BigInt(10000 - bp) * 2n + 10000n) / 20000n);
    if (capitalisable <= 0) return err('import_vat_not_capitalisable', { method, effectiveDate, amountMinor: line.amountMinor, deductibleShareBp: bp });
    return { isImportVat: true, capitalisableMinor: capitalisable, deductibleShareBp: bp, vatMethod: method };
  }
  // Saldo / Pauschal (`saldo`) and not registered (`none`): no deduction exists, so a stated share is a
  // contradiction, refused rather than silently ignored.
  if (typeof bp === 'number' && bp !== 0) return err('invalid_input', { field: 'deductibleShareBp', method });
  return { isImportVat: true, capitalisableMinor: line.amountMinor, deductibleShareBp: 0, vatMethod: method };
}

/** D236 ek-lc-variance: the workspace's fallback variance account (`landed_costs.variance_account`), or null. Two that look alike are none, and the confirm names both. */
function settingVarianceAccountId(ctx: WorkspaceContext): string | null {
  const named = varianceAccountsNamed(ctx);
  return named.length === 1 ? (named[0] as NamedAccount).id : null;
}

/** The accounts the setting names, found the way the chart finds them. */
function varianceAccountsNamed(ctx: WorkspaceContext): NamedAccount[] {
  const number = cutEnds(getSetting<string>(ctx, 'landed_costs.variance_account'));
  return number === '' ? [] : accountsNamed(ctx, number);
}

/**
 * The one account a voucher may put its freight on: the stock account the setting `inventory.control_account` names, the one
 * J06 values (owner, 23.12.2026: refuse any other). Freight on a second account stands in the books beside the stock value
 * that holds it already, and it leaves the book with several stock accounts, which gets no valuation run any more, not even
 * after the voucher is taken back (J06 §12, the gate).
 *
 * The setting itself may name the wrong account: a run or freight of TILL stands on the one the book can be valued on, and
 * freight here would be the first booking that makes them two. Then the voucher waits until a person has named that account or
 * taken what stands there back. The setting does not move away from such an account (`stockAccountMove`), so this is a book of an
 * older version, a run with an account of its own, or a draft that waited.
 */
function freightAccount(ctx: WorkspaceContext, given: string | undefined): { ok: true; accountId: string } | Err {
  const setting = INVENTORY_CONTROL_ACCOUNT_SETTING;
  const { accountId, alike } = stockAccountBySetting(ctx);
  if (accountId === null) {
    return err('needs_inventory_accounts', { accounts: [stockAccountNumber(ctx)], stockAccountNumber: stockAccountNumber(ctx), setting, ...(alike === null ? {} : { looksAlike: alike }) });
  }
  const other = accountStillInUse(ctx, accountId);
  if (other !== null) return err('setting_names_other_account', { setting, stockAccountNumber: stockAccountNumber(ctx), settingShouldName: other.account, closed: other.closed });
  if (given !== undefined && given !== accountId) {
    return err('not_the_stock_account', { field: 'inventoryAccountId', accountNumber: numberOf(ctx, given), stockAccountNumber: stockAccountNumber(ctx), setting });
  }
  return { ok: true, accountId };
}

function numberOf(ctx: WorkspaceContext, accountId: string): string | null {
  const row = ctx.store.db.prepare('SELECT number FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, accountId) as { number: string } | undefined;
  return row?.number ?? null;
}

/** D236 ek-lc-default-method: the split for a voucher that names none (`landed_costs.default_method.<type>`). */
function defaultMethodFor(ctx: WorkspaceContext, componentTypes: readonly string[]): string {
  const methods = new Set(componentTypes.map((t) => getSetting<string>(ctx, `landed_costs.default_method.${t}`)));
  return methods.size === 1 ? ([...methods][0] as string) : 'by_value';
}

/**
 * D236 ek-lc-weight, the named reader of an item's measures (D00 US-D00.11 `weightGrams`, `lengthMm`,
 * `widthMm`, `heightMm`). The columns land with the Artikel build; until they exist every item reads as
 * having none, so by_weight and by_volume are refused (`missing_measure`) unless the caller states the
 * measure per receipt line (`targetMeasures`).
 */
function itemMeasureColumns(ctx: WorkspaceContext): Set<string> {
  const cols = ctx.store.db.prepare('PRAGMA table_info(item)').all() as Array<{ name: string }>;
  return new Set(cols.map((c) => c.name));
}

function itemMeasures(ctx: WorkspaceContext, cols: Set<string>, itemId: string): { weight: number | null; volume: number | null } {
  const hasWeight = cols.has('weight_grams');
  const hasVolume = cols.has('length_mm') && cols.has('width_mm') && cols.has('height_mm');
  if (!hasWeight && !hasVolume) return { weight: null, volume: null };
  const row = ctx.store.db
    .prepare(
      `SELECT ${hasWeight ? 'weight_grams' : 'NULL'} AS w, ${hasVolume ? 'length_mm * width_mm * height_mm' : 'NULL'} AS v
         FROM item WHERE workspace_id = ? AND id = ?`,
    )
    .get(ctx.workspaceId, itemId) as { w: number | null; v: number | null } | undefined;
  return { weight: row?.w ?? null, volume: row?.v ?? null };
}

/**
 * D236 ek-lc-draft: the voucher (other than `exceptVoucherIds`) that HOLDS a receipt line. Only an
 * ALLOCATED voucher holds one; a draft holds nothing (it used to lock the line for good, with no way to
 * discard it).
 */
function lineHeldBy(ctx: WorkspaceContext, grLineId: string, exceptVoucherIds: readonly string[]): string | undefined {
  const rows = ctx.store.db
    .prepare(
      `SELECT v.id AS id FROM landed_cost_target t JOIN landed_cost_voucher v ON v.id = t.voucher_id AND v.workspace_id = t.workspace_id
        WHERE t.workspace_id = ? AND t.goods_receipt_line_id = ? AND v.status = 'allocated'`,
    )
    .all(ctx.workspaceId, grLineId) as Array<{ id: string }>;
  return rows.find((r) => !exceptVoucherIds.includes(r.id))?.id;
}

// --- voucher_create ----------------------------------------------------------------------------

export interface VoucherCreateInput {
  costLines?: Array<{
    componentType?: string;
    description?: string;
    amountMinor?: number;
    vendorId?: string;
    taxCodeId?: string;
    /** D236 ek-lc-import-vat: on an Einfuhrsteuer line under the effective method, the deducted share. */
    deductibleShareBp?: number;
  }>;
  targetGrLineIds?: string[];
  /** D236 ek-lc-weight: per receipt line, the measure by_weight / by_volume split by (overrides the item's). */
  targetMeasures?: Record<string, { weightMilli?: number; volumeMilli?: number }>;
  inventoryAccountId?: string;
  clearingAccountId?: string;
  varianceAccountId?: string;
  variancePolicy?: string;
  allocationMethod?: string;
  isEstimated?: boolean;
  /** D236 ek-lc-estimate (setting `landed_costs.estimates = on`): the estimated voucher this one clears. */
  trueUpOfVoucherId?: string;
  currency?: string;
  fxRate?: string;
  sourceBillIds?: string[];
  /** D236 ek-ch-evv: the BAZG Veranlagungsverfügung number, and the E00 document holding it. */
  evvNumber?: string;
  evvDocumentId?: string;
  effectiveDate?: string;
  notes?: string;
  idempotencyKey?: string;
}

export function landedCostVoucherCreate(ctx: WorkspaceContext, input: VoucherCreateInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;

  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  // §H-IDEMPOTENT: replay a completed create BEFORE any state-dependent guard, so retrying the exact
  // same call returns the original voucher instead of `already_allocated` (the target it created on
  // the first call is now allocated to it). The postEntry / recordAssignment ordering precedent.
  const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'landed_cost_voucher_create');
  if (replay !== undefined) return replay;
  if (!Array.isArray(input.costLines) || input.costLines.length === 0) {
    return err('invalid_input', { field: 'costLines' });
  }
  if (!Array.isArray(input.targetGrLineIds) || input.targetGrLineIds.length === 0) {
    return err('nothing_to_allocate', {});
  }
  if (new Set(input.targetGrLineIds).size !== input.targetGrLineIds.length) {
    return err('invalid_input', { field: 'targetGrLineIds', reason: 'duplicate' });
  }
  if (input.inventoryAccountId !== undefined && (typeof input.inventoryAccountId !== 'string' || !accountExists(ctx, input.inventoryAccountId))) {
    return err('invalid_reference', { field: 'inventoryAccountId' });
  }
  const inventoryAccount = freightAccount(ctx, input.inventoryAccountId);
  if (!inventoryAccount.ok) return inventoryAccount;
  if (typeof input.clearingAccountId !== 'string' || !accountExists(ctx, input.clearingAccountId)) {
    return err('invalid_reference', { field: 'clearingAccountId' });
  }
  // §H-ENUM on the variance policy, and the variance account (if supplied) must exist. The account is
  // OPTIONAL at create: a voucher confirmed while the whole receipt is still on hand has no remainder
  // and needs none. It becomes REQUIRED at confirm only if a remainder actually arises. Absent, the
  // workspace's `landed_costs.variance_account` fills it (D236 ek-lc-variance).
  const variancePolicy = input.variancePolicy ?? DEFAULT_VARIANCE_POLICY;
  if (!VARIANCE_POLICIES.has(variancePolicy)) return err('invalid_input', { field: 'variancePolicy', value: input.variancePolicy });
  if (input.varianceAccountId !== undefined && (typeof input.varianceAccountId !== 'string' || !accountExists(ctx, input.varianceAccountId))) {
    return err('invalid_reference', { field: 'varianceAccountId' });
  }
  const varianceAccountId = input.varianceAccountId ?? settingVarianceAccountId(ctx);
  for (const raw of input.costLines) {
    if (!isComponentType(raw?.componentType)) return err('invalid_input', { field: 'componentType' });
  }
  const method = input.allocationMethod ?? defaultMethodFor(ctx, input.costLines.map((l) => l.componentType as string));
  if (!isAllocationMethod(method)) return err('invalid_input', { field: 'allocationMethod' });
  // D236 ek-lc-fx (§H-FX): a voucher in another currency than the book's needs its rate. It used to take
  // the foreign amount as francs. A base-currency voucher carries no rate (a stated one is not applied).
  const baseCurrency = baseCurrencyOf(ctx);
  const currency = typeof input.currency === 'string' && input.currency.length > 0 ? input.currency.toUpperCase() : baseCurrency;
  const statedRate = typeof input.fxRate === 'string' && input.fxRate.length > 0 ? input.fxRate : null;
  if (currency !== baseCurrency && statedRate === null) {
    return err('needs_fx_rate', { currency, baseCurrency, reason: 'a landed-cost voucher in another currency needs its rate (fxRate)' });
  }
  const fxRate = currency === baseCurrency ? null : statedRate;
  // ONE clock read for the act (critic EBD-3): the default effective date, the row instant and the number year.
  const at = ctx.clock.now();
  const givenDate = input.effectiveDate ?? null;
  const effectiveDate = givenDate === null ? bookToday(ctx, at) : givenDate.slice(0, 10);
  if (!DATE_RE.test(effectiveDate)) return err('invalid_input', { field: 'effectiveDate' });

  // D236 ek-lc-estimate: a true-up names the ESTIMATED, allocated voucher it clears, and only when the
  // workspace turned estimates on. Off (default) keeps today's behaviour: the flag is a mark only.
  let trueUpOf: VoucherRow | null = null;
  if (input.trueUpOfVoucherId !== undefined) {
    if (getSetting<string>(ctx, 'landed_costs.estimates') !== 'on') return err('landed_cost_estimates_off', { setting: 'landed_costs.estimates' });
    const est = typeof input.trueUpOfVoucherId === 'string' ? readVoucher(ctx, input.trueUpOfVoucherId) : undefined;
    if (est === undefined) return err('invalid_reference', { field: 'trueUpOfVoucherId' });
    if (est.is_estimated !== 1 || est.status !== 'allocated') {
      return err('invalid_transition', { field: 'trueUpOfVoucherId', voucherId: est.id, status: est.status, isEstimated: est.is_estimated === 1 });
    }
    if (input.isEstimated === true) return err('invalid_input', { field: 'isEstimated', reason: 'a true-up carries the actual costs' });
    trueUpOf = est;
  }

  // D236 ek-lc-from-bill: every named source bill is a POSTED A17 supplier bill of this workspace (it
  // used to be stored as JSON and never read). The first bill's supplier is the default vendor of a cost
  // line that names none.
  const sourceBillIds = Array.isArray(input.sourceBillIds) ? input.sourceBillIds : [];
  let billVendorId: string | null = null;
  for (const billId of sourceBillIds) {
    const bill = typeof billId === 'string'
      ? (ctx.store.db.prepare('SELECT id, contact_id, status FROM vendor_bill WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, billId) as
          | { id: string; contact_id: string; status: string }
          | undefined)
      : undefined;
    if (bill === undefined) return err('invalid_reference', { field: 'sourceBillIds', vendorBillId: billId });
    if (bill.status !== 'posted') return err('invalid_reference', { field: 'sourceBillIds', vendorBillId: bill.id, reason: 'bill_not_posted', status: bill.status });
    // A47: paid in advance is no freight or duty yet; the final bill is.
    if (isPrepaymentInvoice(ctx, bill.id)) return err('invalid_reference', { field: 'sourceBillIds', vendorBillId: bill.id, reason: 'an Anzahlungsrechnung' });
    // US-C00.8: a posted bill's supplier is frozen while a merge moves the party, so the default vendor a new
    // voucher line takes is the bill supplier's SURVIVOR, never a merged-away tombstone.
    billVendorId ??= resolveContactRef(ctx, bill.contact_id)?.id ?? bill.contact_id;
  }

  // Validate and total the cost components.
  const lines: Array<{
    componentType: string;
    description: string | null;
    amountMinor: number;
    capitalisableMinor: number;
    amountBaseMinor: number;
    vendorId: string | null;
    taxCodeId: string | null;
    deductibleShareBp: number | null;
    vatMethod: string | null;
  }> = [];
  let totalBase = 0;
  for (const raw of input.costLines) {
    if (typeof raw.amountMinor !== 'number' || !Number.isInteger(raw.amountMinor) || raw.amountMinor <= 0) {
      return err('invalid_amount', { field: 'amountMinor' });
    }
    if (raw.vendorId !== undefined) {
      const vendor = ctx.store.db
        .prepare('SELECT id FROM contact WHERE workspace_id = ? AND id = ?')
        .get(ctx.workspaceId, raw.vendorId);
      if (vendor === undefined) return err('invalid_reference', { field: 'vendorId', vendorId: raw.vendorId });
    }
    const taxCodeId = typeof raw.taxCodeId === 'string' && raw.taxCodeId.length > 0 ? raw.taxCodeId : null;
    const judged = judgeImportVat(ctx, effectiveDate, {
      componentType: raw.componentType as string,
      amountMinor: raw.amountMinor,
      taxCodeId,
      deductibleShareBp: raw.deductibleShareBp,
    });
    if ('ok' in judged) return judged;
    const base = toBaseMinor(judged.capitalisableMinor, fxRate);
    if (base === undefined) return err('invalid_input', { field: 'fxRate' });
    totalBase += base;
    lines.push({
      componentType: raw.componentType as string,
      description: typeof raw.description === 'string' ? raw.description : null,
      amountMinor: raw.amountMinor,
      capitalisableMinor: judged.capitalisableMinor,
      amountBaseMinor: base,
      vendorId: raw.vendorId ?? billVendorId,
      taxCodeId,
      deductibleShareBp: judged.deductibleShareBp,
      vatMethod: judged.vatMethod,
    });
  }
  if (totalBase <= 0) return err('invalid_amount', { reason: 'zero_total' });

  // Resolve the targets: each grLine must be a RECOGNISED line (a J02 movement was minted) on a
  // posted, non-reversed receipt, and not held by an ALLOCATED voucher (a draft holds nothing, D236
  // ek-lc-draft; the estimate a true-up clears is the one voucher allowed to hold it).
  const measureCols = itemMeasureColumns(ctx);
  const measures = input.targetMeasures !== null && typeof input.targetMeasures === 'object' ? input.targetMeasures : {};
  const targets: Array<{ grLineId: string; itemId: string; movementId: string; locationId: string; qty: number; valueMinor: number; weight: number | null; volume: number | null }> = [];
  for (const grLineId of input.targetGrLineIds) {
    if (typeof grLineId !== 'string' || grLineId.length === 0) return err('invalid_input', { field: 'targetGrLineIds' });
    const line = ctx.store.db
      .prepare(
        // The quantity is the MAIN units the receipt booked (its movement), never the cartons of the order line: a split
        // by quantity, a weight per piece and the cost per piece all count in it. The value is the line's exact one.
        `SELECT l.id AS id, l.item_id AS item_id, COALESCE(m.qty, l.qty) AS qty,
                COALESCE(l.value_rappen, l.qty * l.unit_cost_rappen) AS value, l.location_id AS location_id,
                l.movement_id AS movement_id, l.reversal_trail_line_id AS reversal_trail_line_id, d.status AS status
           FROM goods_receipt_doc_line l JOIN goods_receipt_doc d ON d.id = l.gr_id AND d.workspace_id = l.workspace_id
           LEFT JOIN stock_movement m ON m.id = l.movement_id AND m.workspace_id = l.workspace_id
          WHERE l.workspace_id = ? AND l.id = ?`,
      )
      .get(ctx.workspaceId, grLineId) as
      | { id: string; item_id: string | null; qty: number; value: number; location_id: string | null; movement_id: string | null; reversal_trail_line_id: string | null; status: string }
      | undefined;
    if (line === undefined) return err('invalid_reference', { goodsReceiptLineId: grLineId });
    if (line.status !== 'posted' || line.reversal_trail_line_id !== null) return err('invalid_reference', { goodsReceiptLineId: grLineId, reason: 'receipt_not_posted' });
    if (line.movement_id === null || line.item_id === null || line.location_id === null) {
      return err('invalid_reference', { goodsReceiptLineId: grLineId, reason: 'line_not_recognised' });
    }
    const holder = lineHeldBy(ctx, grLineId, trueUpOf === null ? [] : [trueUpOf.id]);
    if (holder !== undefined) return err('already_allocated', { goodsReceiptLineId: grLineId, voucherId: holder });
    const stated = measures[grLineId];
    const fromItem = itemMeasures(ctx, measureCols, line.item_id);
    const weight = typeof stated?.weightMilli === 'number' ? stated.weightMilli : fromItem.weight === null ? null : fromItem.weight * line.qty;
    const volume = typeof stated?.volumeMilli === 'number' ? stated.volumeMilli : fromItem.volume === null ? null : fromItem.volume * line.qty;
    targets.push({
      grLineId,
      itemId: line.item_id,
      movementId: line.movement_id,
      locationId: line.location_id,
      qty: line.qty,
      valueMinor: line.value,
      weight: weight !== null && Number.isFinite(weight) ? Math.trunc(weight) : null,
      volume: volume !== null && Number.isFinite(volume) ? Math.trunc(volume) : null,
    });
  }
  // D236 ek-lc-weight: by weight or by volume only when EVERY target has the measure; refused in words,
  // never a silent fall back to by value.
  if (method === 'by_weight' || method === 'by_volume') {
    const missing = targets.filter((t) => !hasMeasure(method === 'by_weight' ? t.weight : t.volume)).map((t) => t.grLineId);
    if (missing.length > 0) return err('missing_measure', { method, goodsReceiptLineIds: missing });
  }
  const evvNumber = typeof input.evvNumber === 'string' && input.evvNumber.trim().length > 0 ? input.evvNumber.trim() : null;
  const evvDocumentId = typeof input.evvDocumentId === 'string' && input.evvDocumentId.length > 0 ? input.evvDocumentId : null;

  return runTx(ctx, 'landed_cost_voucher_create', input.idempotencyKey, () => {
    if (!isCalendarDate(effectiveDate)) return err('invalid_input', { field: 'effectiveDate' });
    const voucherId = ctx.ids.next('lcv');
    const now = at;
    ctx.store.db
      .prepare(
        `INSERT INTO landed_cost_voucher
           (id, workspace_id, number, status, is_estimated, currency, fx_rate, total_cost_minor,
            allocation_method, source_bill_ids, inventory_account_id, clearing_account_id,
            variance_account_id, variance_policy, effective_date,
            notes, created_at, created_by, idempotency_key, true_up_of_voucher_id, evv_number, evv_document_id)
         VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        voucherId,
        ctx.workspaceId,
        nextNumber(ctx, now),
        input.isEstimated === true ? 1 : 0,
        currency,
        fxRate,
        totalBase,
        method,
        sourceBillIds.length > 0 ? JSON.stringify(sourceBillIds) : null,
        inventoryAccount.accountId,
        input.clearingAccountId,
        varianceAccountId,
        variancePolicy,
        effectiveDate,
        typeof input.notes === 'string' ? input.notes : null,
        now,
        ctx.actor,
        input.idempotencyKey,
        trueUpOf?.id ?? null,
        evvNumber,
        evvDocumentId,
      );
    for (const l of lines) {
      ctx.store.db
        .prepare(
          `INSERT INTO landed_cost_line (id, workspace_id, voucher_id, component_type, description,
             amount_minor, amount_base_minor, vendor_id, tax_code_id, created_at,
             capitalisable_minor, deductible_share_bp, vat_method)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          ctx.ids.next('lcl'),
          ctx.workspaceId,
          voucherId,
          l.componentType,
          l.description,
          l.amountMinor,
          l.amountBaseMinor,
          l.vendorId,
          l.taxCodeId,
          now,
          l.capitalisableMinor,
          l.deductibleShareBp,
          l.vatMethod,
        );
    }
    for (const t of targets) {
      ctx.store.db
        .prepare(
          `INSERT INTO landed_cost_target (id, workspace_id, voucher_id, goods_receipt_line_id, item_id,
             original_movement_id, location_id, base_qty, base_value_minor, weight_milli, volume_milli, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(ctx.ids.next('lct'), ctx.workspaceId, voucherId, t.grLineId, t.itemId, t.movementId, t.locationId, t.qty, t.valueMinor, t.weight, t.volume, now);
    }
    ctx.audit.record({ entityKind: SOURCE_DOC_TYPE, entityId: voucherId, action: 'create', actor: ctx.actor, at: now });
    return ok(voucherPayload(ctx, voucherId));
  });
}

// --- allocate_preview (pure) -------------------------------------------------------------------

function buildAllocatorTargets(targets: TargetRow[]): AllocatorTarget[] {
  return targets.map((t) => ({
    id: t.id,
    itemId: t.item_id,
    originalMovementId: t.original_movement_id,
    baseValueMinor: t.base_value_minor,
    baseQty: t.base_qty,
    weightMilli: t.weight_milli,
    volumeMilli: t.volume_milli,
  }));
}

function runAllocation(v: VoucherRow, targets: TargetRow[], method: AllocationMethod, manualShares: Record<string, number> | undefined): AllocationPreview | { error: string } {
  const input = manualShares === undefined
    ? { totalCostMinor: v.total_cost_minor, method }
    : { totalCostMinor: v.total_cost_minor, method, manualShares };
  return allocate(input, buildAllocatorTargets(targets));
}

export interface AllocatePreviewInput {
  voucherId?: string;
  method?: string;
  manualShares?: Record<string, number>;
}

export function landedCostAllocatePreview(ctx: WorkspaceContext, input: AllocatePreviewInput): Result {
  const capable = ctx.capabilities.assert(READ_CAP);
  if (!capable.ok) return capable;
  if (typeof input.voucherId !== 'string' || input.voucherId.length === 0) return err('invalid_input', { field: 'voucherId' });
  const v = readVoucher(ctx, input.voucherId);
  if (v === undefined) return err('not_found', { voucherId: input.voucherId });

  const method = input.method ?? v.allocation_method;
  if (!isAllocationMethod(method)) return err('invalid_input', { field: 'method' });
  const targets = readTargets(ctx, v.id);
  const preview = runAllocation(v, targets, method, input.manualShares);
  if ('error' in preview) return err(preview.error, { voucherId: v.id, method });
  return ok({ voucherId: v.id, ...preview });
}

// --- allocate_confirm --------------------------------------------------------------------------

export interface AllocateConfirmInput {
  voucherId?: string;
  method?: string;
  manualShares?: Record<string, number>;
  effectiveDate?: string;
  idempotencyKey?: string;
}

/**
 * D236: re-check, at confirm and inside its transaction, everything create checked that time can have
 * moved. A draft holds nothing (ek-lc-draft), so another voucher may have been allocated on one of its
 * lines since; a receipt may have been reversed; and an Einfuhrsteuer line judged under one VAT method
 * era may not be confirmed on a date another era governs (ek-lc-import-vat).
 */
function confirmGuards(ctx: WorkspaceContext, v: VoucherRow, targets: TargetRow[], effectiveDate: string): Result | null {
  // The setting may have changed since the draft, and a draft of an older version may name any account.
  const inventoryAccount = freightAccount(ctx, v.inventory_account_id);
  if (!inventoryAccount.ok) return inventoryAccount;
  for (const t of targets) {
    const line = ctx.store.db
      .prepare(
        `SELECT d.status AS status, l.reversal_trail_line_id AS rev
           FROM goods_receipt_doc_line l JOIN goods_receipt_doc d ON d.id = l.gr_id AND d.workspace_id = l.workspace_id
          WHERE l.workspace_id = ? AND l.id = ?`,
      )
      .get(ctx.workspaceId, t.goods_receipt_line_id) as { status: string; rev: string | null } | undefined;
    if (line === undefined || line.status !== 'posted' || line.rev !== null) {
      return err('invalid_reference', { goodsReceiptLineId: t.goods_receipt_line_id, reason: 'receipt_not_posted' });
    }
    const holder = lineHeldBy(ctx, t.goods_receipt_line_id, v.true_up_of_voucher_id === null ? [v.id] : [v.id, v.true_up_of_voucher_id]);
    if (holder !== undefined) return err('already_allocated', { goodsReceiptLineId: t.goods_receipt_line_id, voucherId: holder });
  }
  const method = methodOn(ctx, effectiveDate).method;
  for (const l of readLines(ctx, v.id)) {
    if (l.vat_method !== null && l.vat_method !== method) {
      return err('import_vat_not_capitalisable', { reason: 'method_era_differs', judgedUnder: l.vat_method, method, effectiveDate });
    }
  }
  return null;
}

export function landedCostAllocateConfirm(ctx: WorkspaceContext, input: AllocateConfirmInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  if (typeof input.voucherId !== 'string' || input.voucherId.length === 0) return err('invalid_input', { field: 'voucherId' });
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }

  return runTx(ctx, 'landed_cost_allocate_confirm', input.idempotencyKey, () => {
    const v = readVoucher(ctx, input.voucherId as string);
    if (v === undefined) return err('not_found', { voucherId: input.voucherId });
    if (v.status !== 'draft') return err('invalid_transition', { voucherId: v.id, status: v.status });

    const method = input.method ?? v.allocation_method;
    if (!isAllocationMethod(method)) return err('invalid_input', { field: 'method' });
    const effectiveDate = (input.effectiveDate ?? v.effective_date).slice(0, 10);
    if (!isCalendarDate(effectiveDate)) return err('invalid_input', { field: 'effectiveDate' });
    // §H-PERIOD against the date the cost lands, before any write.
    const periodOpen = ctx.periods.assertOpen(effectiveDate);
    if (!periodOpen.ok) return periodOpen;

    const targets = readTargets(ctx, v.id);
    const guarded = confirmGuards(ctx, v, targets, effectiveDate);
    if (guarded !== null) return guarded;
    // The part of a cost a write-down takes off again is worked out against the item's value now, so an old book is asked
    // before anything reaches the books (J06 §11.12). A reversal takes the same figures back and asks nothing.
    const open = askOldWriteDownsFrom(ctx, effectiveDate, [...new Set(targets.map((t) => t.item_id))]);
    if (open !== null) return open;
    const preview = runAllocation(v, targets, method, input.manualShares);
    if ('error' in preview) return err(preview.error, { voucherId: v.id, method });
    if (preview.residualMinor !== 0) return err('allocation_residual', { residualMinor: preview.residualMinor });

    // D236 ek-lc-variance: a draft created before the workspace named its variance account takes it now.
    const varianceAccountId = v.variance_account_id ?? settingVarianceAccountId(ctx);

    // D236 ek-lc-estimate: a true-up clears its estimate in the SAME transaction, through the estimate's
    // own exact-mirror reversal, before the actual costs are allocated. The net effect on stock and on
    // the GL is the difference; both entries stay in the journal, permanently linked.
    let clearedEstimateId: string | null = null;
    if (v.true_up_of_voucher_id !== null) {
      if (getSetting<string>(ctx, 'landed_costs.estimates') !== 'on') return err('landed_cost_estimates_off', { setting: 'landed_costs.estimates' });
      const est = readVoucher(ctx, v.true_up_of_voucher_id);
      if (est === undefined || est.status !== 'allocated') {
        return err('invalid_transition', { field: 'trueUpOfVoucherId', voucherId: v.true_up_of_voucher_id, status: est?.status ?? null });
      }
      const cleared = reverseAllocatedInner(ctx, est, `true-up ${v.number}`);
      if (!cleared.ok) return cleared;
      clearedEstimateId = est.id;
    }

    const targetById = new Map(targets.map((t) => [t.id, t]));
    // The distinct items this voucher touches, and their book value BEFORE any cost movement is
    // written, read through J03 (`itemBookValueMinor`). The confirm capitalises exactly the rise J03
    // reports for these items and expenses the rest, so the GL inventory move equals the sub-ledger
    // change by construction (OP11) instead of by a second, driftable calculation.
    const affectedItems = new Set<string>();
    for (const line of preview.lines) {
      if (line.allocatedMinor === 0) continue;
      affectedItems.add((targetById.get(line.targetId) as TargetRow).item_id);
    }
    const bookBefore = new Map<string, number>();
    for (const itemId of affectedItems) bookBefore.set(itemId, itemBookValueMinor(ctx, itemId));

    let posted = 0;
    // 1) Per target: a J02 landed_cost movement carrying its allocated cost, bound to the original
    // receipt movement so J03 folds it onto that exact layer.
    for (const line of preview.lines) {
      if (line.allocatedMinor === 0) continue;
      const t = targetById.get(line.targetId) as TargetRow;
      const moved = inventoryMove(ctx, {
        itemId: t.item_id,
        locationId: t.location_id,
        qty: 0,
        movementType: 'landed_cost',
        costAmountMinor: line.allocatedMinor,
        refMovementId: t.original_movement_id,
        effectiveDate,
        sourceDocumentType: SOURCE_DOC_TYPE,
        sourceDocumentId: v.id,
        description: `Landed cost ${v.number}`,
        idempotencyKey: `${v.id}:conf:${t.id}`,
      });
      if (!moved.ok) return moved;
      const movementId = (moved.movement as { id: string }).id;
      ctx.store.db
        .prepare(
          `UPDATE landed_cost_target SET allocated_minor = ?, unit_impact_minor = ?, movement_id = ?
             WHERE workspace_id = ? AND id = ?`,
        )
        .run(line.allocatedMinor, line.unitImpactMinor, movementId, ctx.workspaceId, t.id);
      posted += line.allocatedMinor;
    }
    if (posted !== v.total_cost_minor) return err('allocation_residual', { residualMinor: v.total_cost_minor - posted });

    // 2) THE SPLIT (the money-path correction). The CAPITALIZABLE share is exactly what J03 now
    // carries for these items: the on-hand fraction for weighted-average and FIFO (a partially issued
    // receipt keeps only remaining/original on the balance sheet), and ZERO for a standard-cost item
    // (its landed cost is purchase-price variance, never inventory). It is read back from the SAME J03
    // path, so `Dr inventory-control` can never exceed or fall short of the sub-ledger change. The
    // REMAINDER (already-issued units, and a standard-cost item's whole landed cost) is what J03 does
    // NOT carry: capitalising it would overstate the Bilanzwert (OR 960) and break OP11.
    let capitalized = 0;
    for (const itemId of affectedItems) {
      capitalized += itemBookValueMinor(ctx, itemId) - (bookBefore.get(itemId) as number);
    }
    // Adding a positive landed cost can only raise an item's value (weighted-average / FIFO) or leave
    // it flat (standard cost), and it can never raise it by more than was posted. The clamp is a guard
    // against a pathological rounding artefact; in every normal case `capitalized` is the exact J03
    // delta and neither bound bites, so GL and the sub-ledger stay equal to the Rappen.
    if (capitalized < 0) capitalized = 0;
    if (capitalized > posted) capitalized = posted;
    const variance = posted - capitalized;

    // The variance policy governs the remainder. `strict` refuses to leave one at all; `expense_excess`
    // routes it to the variance account, which must exist once a remainder is real.
    const variancePolicy = v.variance_policy ?? DEFAULT_VARIANCE_POLICY;
    if (variance > 0) {
      if (variancePolicy === 'strict') {
        return err('landed_cost_variance_not_permitted', { capitalizedMinor: capitalized, varianceMinor: variance });
      }
      if (varianceAccountId === null) {
        const alike = varianceAccountsNamed(ctx);
        return err('variance_account_required', { varianceMinor: variance, setting: 'landed_costs.variance_account', ...(alike.length > 1 ? { looksAlike: alike } : {}) });
      }
    }

    // 3) ONE balanced A02 entry: Dr inventory control (the capitalizable share), Dr variance/COGS (the
    // remainder), Cr landed-cost clearing / accrued costs (the whole posted total). Lines with a zero
    // amount are omitted so the entry the reversal must mirror has exactly the lines it needs and no
    // empty ones (a fully on-hand receipt has no variance line; a standard-cost item has no inventory
    // line).
    const journalLines: Array<{ account: string; debit?: number; credit?: number }> = [];
    if (capitalized > 0) journalLines.push({ account: v.inventory_account_id, debit: capitalized });
    if (variance > 0) journalLines.push({ account: varianceAccountId as string, debit: variance });
    journalLines.push({ account: v.clearing_account_id, credit: posted });
    const journal = postEventInternalChecked(ctx, 'landed cost allocated', {
      date: effectiveDate,
      source: 'landed_cost',
      description: `Landed cost ${v.number}`,
      idempotencyKey: `${v.id}:conf:journal`,
      lines: journalLines,
    }, 'landed_cost_allocate_confirm_internal');
    if (!journal.ok) return journal;
    const journalEntryId = journal.entryId;

    // 4) Trust nothing, including our own posting path: read the entry back and assert it is the
    // balanced split it asked for, on the accounts and amounts asked for (the A01 precedent). The
    // inventory debit MUST equal the capitalizable share (== the J03 rise), never the raw total.
    const check = readEntry(ctx, { entryId: journalEntryId });
    if (!check.ok) return check;
    const debit = check.lines.reduce((s, l) => s + l.debit, 0);
    const credit = check.lines.reduce((s, l) => s + l.credit, 0);
    const invOk = capitalized === 0 || check.lines.some((l) => l.account === v.inventory_account_id && l.debit === capitalized);
    const varOk = variance === 0 || check.lines.some((l) => l.account === varianceAccountId && l.debit === variance);
    const clrOk = check.lines.some((l) => l.account === v.clearing_account_id && l.credit === posted);
    if (debit !== credit || debit !== posted || !invOk || !varOk || !clrOk) {
      return err('posting_verification_failed', { entryId: journalEntryId });
    }

    const now = ctx.clock.now();
    // Persist the exact split the confirm posted (and the policy and variance account it resolved), so
    // the reverse mirrors THIS entry rather than recomputing a figure that any issue between confirm
    // and reverse would have moved. A reversal must negate the original line for line, not re-derive it.
    ctx.store.db
      .prepare(
        `UPDATE landed_cost_voucher SET status = 'allocated', allocation_method = ?, journal_entry_id = ?,
           variance_policy = ?, variance_account_id = ?, capitalized_minor = ?, variance_minor = ?,
           effective_date = ?, allocated_at = ?, allocated_by = ? WHERE workspace_id = ? AND id = ?`,
      )
      .run(method, journalEntryId, variancePolicy, varianceAccountId, capitalized, variance, effectiveDate, now, ctx.actor, ctx.workspaceId, v.id);
    ctx.audit.record({ entityKind: SOURCE_DOC_TYPE, entityId: v.id, action: 'post', actor: ctx.actor, at: now });

    // `allocatedVoucherId` keys the D236 `landed_cost.allocated` event (ek-agent-events); it is set only
    // on a confirm that actually allocated, so a refusal emits nothing.
    return ok({ ...voucherPayload(ctx, v.id), journalEntryId, allocation: preview, allocatedVoucherId: v.id, clearedEstimateId });
  });
}

// --- reverse -----------------------------------------------------------------------------------

export interface ReverseInput {
  voucherId?: string;
  reason?: string;
  idempotencyKey?: string;
}

/**
 * The exact-mirror reversal of an ALLOCATED voucher, WITHOUT its own transaction: the caller holds one
 * (`landedCostReverse`, the receipt reversal that takes its landed cost along, a true-up clearing its
 * estimate). Every write is keyed by the voucher id, so the mirror is the same whichever caller runs it.
 */
function reverseAllocatedInner(ctx: WorkspaceContext, v: VoucherRow, reason: string | null): Result {
  if (v.status !== 'allocated') return err('invalid_transition', { voucherId: v.id, status: v.status });
  if (v.journal_entry_id === null) return err('invalid_transition', { voucherId: v.id, reason: 'no_journal' });

  const effectiveDate = v.effective_date;
  const periodOpen = ctx.periods.assertOpen(effectiveDate);
  if (!periodOpen.ok) return periodOpen;

  const targets = readTargets(ctx, v.id);
  let reversed = 0;
  // 1) A compensating landed_cost movement per target: same referenced receipt layer, NEGATED cost,
  // so J03 nets the layer's landed cost straight back to zero.
  for (const t of targets) {
    if (t.allocated_minor === 0 || t.movement_id === null) continue;
    const moved = inventoryMove(ctx, {
      itemId: t.item_id,
      locationId: t.location_id,
      qty: 0,
      movementType: 'landed_cost',
      costAmountMinor: -t.allocated_minor,
      refMovementId: t.original_movement_id,
      effectiveDate,
      sourceDocumentType: SOURCE_DOC_TYPE,
      sourceDocumentId: v.id,
      description: `Landed cost reversal ${v.number}`,
      idempotencyKey: `${v.id}:rev:${t.id}`,
    }, { storedDay: true });
    if (!moved.ok) return moved;
    const movementId = (moved.movement as { id: string }).id;
    ctx.store.db
      .prepare('UPDATE landed_cost_target SET reversal_movement_id = ? WHERE workspace_id = ? AND id = ?')
      .run(movementId, ctx.workspaceId, t.id);
    reversed += t.allocated_minor;
  }

  // 2) The reversing A02 entry: the EXACT mirror of the confirm entry (source='reversal' enforces
  // the per-line negation), so the GL nets flat. It negates the SAME split the confirm posted, read
  // from the stored `capitalized_minor` / `variance_minor`: the confirm's `Dr inventory` becomes
  // `Cr inventory`, its `Dr variance` becomes `Cr variance`, and the whole total returns to clearing
  // on the debit. A line the confirm omitted (zero capitalizable, or zero variance) is omitted here
  // too, so the mirror matches line for line.
  const capitalized = v.capitalized_minor ?? reversed;
  const variance = v.variance_minor ?? 0;
  const reverseLines: Array<{ account: string; debit?: number; credit?: number }> = [];
  if (capitalized > 0) reverseLines.push({ account: v.inventory_account_id, credit: capitalized });
  if (variance > 0) reverseLines.push({ account: v.variance_account_id as string, credit: variance });
  reverseLines.push({ account: v.clearing_account_id, debit: capitalized + variance });
  const journal = postEventInternalChecked(ctx, 'landed cost reversed', {
    date: effectiveDate,
    source: 'reversal',
    reversesEntryId: v.journal_entry_id,
    // D236 ek-lc-reason: the person's own words, or none; never a canned sentence nobody said.
    description: reason === null ? `Landed cost reversal ${v.number}` : `Landed cost reversal ${v.number}: ${reason}`,
    idempotencyKey: `${v.id}:rev:journal`,
    lines: reverseLines,
  }, 'landed_cost_reverse_internal');
  if (!journal.ok) return journal;

  const now = ctx.clock.now();
  ctx.store.db
    .prepare(
      `UPDATE landed_cost_voucher SET status = 'reversed', reverse_journal_entry_id = ?, reversed_at = ?,
         reversed_by = ?, reverse_reason = ? WHERE workspace_id = ? AND id = ?`,
    )
    .run(journal.entryId, now, ctx.actor, reason, ctx.workspaceId, v.id);
  ctx.audit.record({ entityKind: SOURCE_DOC_TYPE, entityId: v.id, action: 'reverse', actor: ctx.actor, at: now });
  return ok({ reverseJournalEntryId: journal.entryId });
}

export function landedCostReverse(ctx: WorkspaceContext, input: ReverseInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  const mayNotCancel = cancelRefused(ctx);
  if (mayNotCancel !== null) return mayNotCancel;
  if (typeof input.voucherId !== 'string' || input.voucherId.length === 0) return err('invalid_input', { field: 'voucherId' });
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  // D204: the reverse needs no reason; the voucher keeps who (`reversed_by`) and when.
  const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim() : null;

  return runTx(ctx, 'landed_cost_reverse', input.idempotencyKey, () => {
    const v = readVoucher(ctx, input.voucherId as string);
    if (v === undefined) return err('not_found', { voucherId: input.voucherId });
    const done = reverseAllocatedInner(ctx, v, reason);
    if (!done.ok) return done;
    const reverseJournalEntryId = (done as unknown as { reverseJournalEntryId: string }).reverseJournalEntryId;
    // `reversedVoucherId` keys the D236 `landed_cost.reversed` event (ek-agent-events).
    return ok({ ...voucherPayload(ctx, v.id), reverseJournalEntryId, reversedVoucherId: v.id });
  });
}

// --- D236 ek-lc-draft: discard a draft ------------------------------------------------------------

export interface VoucherCancelInput {
  voucherId?: string;
  reason?: string;
  idempotencyKey?: string;
}

/**
 * Discard a DRAFT voucher (`draft -> cancelled`). A draft has no movement and no journal, so nothing in
 * the books changes; the voucher stays, marked with who, when and a given reason (D204: none required).
 * An allocated voucher is reversed, never cancelled.
 */
export function landedCostVoucherCancel(ctx: WorkspaceContext, input: VoucherCancelInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  if (typeof input.voucherId !== 'string' || input.voucherId.length === 0) return err('invalid_input', { field: 'voucherId' });
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim() : null;
  return runTx(ctx, 'landed_cost_voucher_cancel', input.idempotencyKey, () => {
    const v = readVoucher(ctx, input.voucherId as string);
    if (v === undefined) return err('not_found', { voucherId: input.voucherId });
    if (v.status !== 'draft') return err('invalid_transition', { voucherId: v.id, status: v.status });
    const now = ctx.clock.now();
    ctx.store.db
      .prepare(
        `UPDATE landed_cost_voucher SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?, cancel_reason = ?
          WHERE workspace_id = ? AND id = ? AND status = 'draft'`,
      )
      .run(now, ctx.actor, reason, ctx.workspaceId, v.id);
    ctx.audit.record({ entityKind: SOURCE_DOC_TYPE, entityId: v.id, action: 'cancel', actor: ctx.actor, at: now });
    return ok({ ...voucherPayload(ctx, v.id), cancelledVoucherId: v.id });
  });
}

// --- D236 ek-use-reverse-lc: a receipt reversal takes its landed cost along ----------------------

/**
 * Called by I02's `goodsReceiptReverse` INSIDE its transaction (one guarded call line, `// D236 LC
 * hook`), before the receipt's own return movements: every ALLOCATED voucher holding a line of this
 * receipt is reversed through its exact-mirror reversing entry (the stock still carries the cost, so the
 * mirror is exact), and every DRAFT naming one is discarded. A refusal (a sealed period, say) rolls the
 * whole receipt reversal back. It used to leave the cost booked on goods that went back.
 */
export function reverseLandedCostsOfReceipt(ctx: WorkspaceContext, grId: string, reason: string | null): Result {
  const vouchers = ctx.store.db
    .prepare(
      `SELECT DISTINCT v.id AS id FROM landed_cost_voucher v
         JOIN landed_cost_target t ON t.voucher_id = v.id AND t.workspace_id = v.workspace_id
         JOIN goods_receipt_doc_line l ON l.id = t.goods_receipt_line_id AND l.workspace_id = t.workspace_id
        WHERE v.workspace_id = ? AND l.gr_id = ? AND v.status IN ('draft', 'allocated')
        ORDER BY v.id`,
    )
    .all(ctx.workspaceId, grId) as Array<{ id: string }>;
  if (vouchers.length === 0) return ok({ reversedVoucherIds: [], cancelledVoucherIds: [] });
  // The receipt takes its landed cost along, so whoever takes it back needs the right that booked the landed cost.
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  // `landed_costs.receipt_reversal` (D172): `reverse` (default) takes the landed cost along; `refuse` refuses
  // the receipt reversal while an allocated voucher holds one of its lines (`has_landed_cost`), so the person
  // reverses the voucher first. A voucher spanning several receipts is one entry, so it goes back whole.
  if (getSetting<string>(ctx, 'landed_costs.receipt_reversal') === 'refuse') {
    const allocated = vouchers.map((r) => readVoucher(ctx, r.id) as VoucherRow).filter((v) => v.status === 'allocated');
    if (allocated.length > 0) {
      return err('has_landed_cost', { grId, voucherIds: allocated.map((v) => v.id), numbers: allocated.map((v) => v.number), setting: 'landed_costs.receipt_reversal' });
    }
  }
  const reversedVoucherIds: string[] = [];
  const cancelledVoucherIds: string[] = [];
  const now = ctx.clock.now();
  for (const { id } of vouchers) {
    const v = readVoucher(ctx, id) as VoucherRow;
    if (v.status === 'allocated') {
      const done = reverseAllocatedInner(ctx, v, reason ?? `goods receipt reversed`);
      if (!done.ok) return done;
      reversedVoucherIds.push(v.id);
    } else {
      ctx.store.db
        .prepare(
          `UPDATE landed_cost_voucher SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?, cancel_reason = ?
            WHERE workspace_id = ? AND id = ? AND status = 'draft'`,
        )
        .run(now, ctx.actor, reason ?? 'goods receipt reversed', ctx.workspaceId, v.id);
      ctx.audit.record({ entityKind: SOURCE_DOC_TYPE, entityId: v.id, action: 'cancel', actor: ctx.actor, at: now });
      cancelledVoucherIds.push(v.id);
    }
  }
  return ok({ reversedVoucherIds, cancelledVoucherIds });
}

// --- D236 ek-ch-evv: file the Veranlagungsverfügung -----------------------------------------------

export interface SetEvvInput {
  voucherId?: string;
  evvNumber?: string;
  evvDocumentId?: string | null;
  idempotencyKey?: string;
}

/**
 * File (or correct) the BAZG Veranlagungsverfügung on a voucher: its number and, optionally, the E00
 * document that holds the electronic original (GeBüV). A document field, not a booking: it moves no
 * money in any status, so an allocated voucher takes it too.
 */
export function landedCostSetEvv(ctx: WorkspaceContext, input: SetEvvInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  if (typeof input.voucherId !== 'string' || input.voucherId.length === 0) return err('invalid_input', { field: 'voucherId' });
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const evvNumber = typeof input.evvNumber === 'string' ? input.evvNumber.trim() : '';
  if (evvNumber.length === 0) return err('invalid_input', { field: 'evvNumber' });
  const documentId = typeof input.evvDocumentId === 'string' && input.evvDocumentId.length > 0 ? input.evvDocumentId : null;
  return runTx(ctx, 'landed_cost_set_evv', input.idempotencyKey, () => {
    const v = readVoucher(ctx, input.voucherId as string);
    if (v === undefined) return err('not_found', { voucherId: input.voucherId });
    if (v.status === 'cancelled') return err('invalid_transition', { voucherId: v.id, status: v.status });
    const now = ctx.clock.now();
    ctx.store.db
      .prepare('UPDATE landed_cost_voucher SET evv_number = ?, evv_document_id = ? WHERE workspace_id = ? AND id = ?')
      .run(evvNumber, documentId, ctx.workspaceId, v.id);
    ctx.audit.record({ entityKind: SOURCE_DOC_TYPE, entityId: v.id, action: 'update', actor: ctx.actor, at: now });
    return ok(voucherPayload(ctx, v.id));
  });
}

/**
 * D236 ek-ch-evv, the Pendenz reader: under `purchasing.evv_check = warn`, the live vouchers (draft or
 * allocated) that carry an Einfuhrsteuer line and no Veranlagungsverfügung. `off` (default): none.
 */
export function landedCostsMissingEvv(ctx: WorkspaceContext): Array<{ voucherId: string; number: string; status: string; effectiveDate: string }> {
  if (getSetting<string>(ctx, 'purchasing.evv_check') !== 'warn') return [];
  const rows = ctx.store.db
    .prepare(
      `SELECT v.id AS id, v.number AS number, v.status AS status, v.effective_date AS effective_date
         FROM landed_cost_voucher v
        WHERE v.workspace_id = ? AND v.status IN ('draft', 'allocated') AND (v.evv_number IS NULL OR v.evv_number = '')
          AND EXISTS (SELECT 1 FROM landed_cost_line l
                       WHERE l.workspace_id = v.workspace_id AND l.voucher_id = v.id AND l.vat_method IS NOT NULL)
        ORDER BY v.effective_date, v.number`,
    )
    .all(ctx.workspaceId) as Array<{ id: string; number: string; status: string; effective_date: string }>;
  return rows.map((r) => ({ voucherId: r.id, number: r.number, status: r.status, effectiveDate: r.effective_date }));
}

// --- D236 ek-lc-picker / ek-lc-many / ek-lc-from-bill: what a voucher can be made from -------------

/**
 * The read behind the Studio's voucher form (and an agent's): the receipt lines a voucher may target
 * (recognised lines of posted, non-reversed receipts, each with whether an allocated voucher holds it),
 * and the posted supplier bills a voucher may be made from. Replaces the picker that read the wrong
 * field of `goods_receipt_list` and so always offered nothing (ek-lc-picker).
 */
export function landedCostSources(ctx: WorkspaceContext): Result {
  const capable = ctx.capabilities.assert(READ_CAP);
  if (!capable.ok) return capable;
  const lines = ctx.store.db
    .prepare(
      `SELECT l.id AS id, l.gr_id AS gr_id, d.number AS gr_number, d.received_at AS received_at,
              c.name AS supplier_name, l.line_no AS line_no, l.item_id AS item_id, i.name AS item_name,
              COALESCE(m.qty, l.qty) AS qty, COALESCE(l.value_rappen, l.qty * l.unit_cost_rappen) AS value,
              (SELECT v.number FROM landed_cost_target t JOIN landed_cost_voucher v ON v.id = t.voucher_id AND v.workspace_id = t.workspace_id
                WHERE t.workspace_id = l.workspace_id AND t.goods_receipt_line_id = l.id AND v.status = 'allocated' LIMIT 1) AS held_by
         FROM goods_receipt_doc_line l
         JOIN goods_receipt_doc d ON d.id = l.gr_id AND d.workspace_id = l.workspace_id
         LEFT JOIN stock_movement m ON m.id = l.movement_id AND m.workspace_id = l.workspace_id
         LEFT JOIN contact c ON c.id = d.supplier_contact_id AND c.workspace_id = d.workspace_id
         LEFT JOIN item i ON i.id = l.item_id AND i.workspace_id = l.workspace_id
        WHERE l.workspace_id = ? AND d.status = 'posted' AND l.movement_id IS NOT NULL
          AND l.reversal_trail_line_id IS NULL
        ORDER BY d.received_at DESC, d.number DESC, l.line_no`,
    )
    .all(ctx.workspaceId) as Array<{
    id: string; gr_id: string; gr_number: string; received_at: string; supplier_name: string | null; line_no: number;
    item_id: string; item_name: string | null; qty: number; value: number; held_by: string | null;
  }>;
  const bills = ctx.store.db
    .prepare(
      `SELECT b.id AS id, b.contact_id AS contact_id, c.name AS contact_name, b.vendor_reference AS vendor_reference,
              b.bill_date AS bill_date, b.currency AS currency, b.net_minor AS net_minor, b.fx_rate AS fx_rate
         FROM vendor_bill b LEFT JOIN contact c ON c.id = b.contact_id AND c.workspace_id = b.workspace_id
        WHERE b.workspace_id = ? AND b.status = 'posted' AND ${notPrepaymentInvoice('b')}
        ORDER BY b.bill_date DESC, b.id DESC LIMIT 200`,
    )
    .all(ctx.workspaceId) as Array<{
    id: string; contact_id: string; contact_name: string | null; vendor_reference: string | null; bill_date: string;
    currency: string; net_minor: number; fx_rate: string | null;
  }>;
  // D236 ek-lc-weight: the item's own measure per line (null until Artikel carries one), so the Studio
  // offers by weight / by volume prefilled and asks for the measure a line lacks.
  const measureCols = itemMeasureColumns(ctx);
  const measureOf = (itemId: string): { weightMilli: number | null; volumeMilli: number | null } => {
    const m = itemMeasures(ctx, measureCols, itemId);
    return { weightMilli: m.weight, volumeMilli: m.volume };
  };
  return ok({
    receiptLines: lines.map((l) => ({
      ...measureOf(l.item_id),
      id: l.id,
      grId: l.gr_id,
      grNumber: l.gr_number,
      receivedAt: l.received_at,
      supplierName: l.supplier_name,
      lineNo: l.line_no,
      itemId: l.item_id,
      itemName: l.item_name,
      qty: l.qty,
      // Per main unit (whole Rappen, shown); the value is the exact one.
      unitCostMinor: l.qty > 0 ? Math.round(l.value / l.qty) : 0,
      valueMinor: l.value,
      heldBy: l.held_by,
    })),
    // US-C00.8: a posted bill names its supplier as booked; the picker shows the merged party as one.
    bills: bills.map((b) => {
      const party = resolveContactRef(ctx, b.contact_id);
      return {
        id: b.id,
        contactId: party?.id ?? b.contact_id,
        contactName: party?.name ?? b.contact_name,
        vendorReference: b.vendor_reference,
        billDate: b.bill_date,
        currency: b.currency,
        netMinor: b.net_minor,
        fxRate: b.fx_rate,
      };
    }),
  });
}

// --- list + get --------------------------------------------------------------------------------

export interface ListInput {
  status?: string | string[];
  itemId?: string;
  fromDate?: string;
  toDate?: string;
}

export function landedCostList(ctx: WorkspaceContext, input: ListInput = {}): Result {
  const capable = ctx.capabilities.assert(READ_CAP);
  if (!capable.ok) return capable;

  const clauses = ['v.workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  const statusRaw = input.status;
  const statuses = Array.isArray(statusRaw) ? statusRaw : typeof statusRaw === 'string' && statusRaw.length > 0 ? [statusRaw] : [];
  const validStatuses = statuses.filter((s) => s === 'draft' || s === 'allocated' || s === 'reversed' || s === 'cancelled');
  if (validStatuses.length > 0) {
    clauses.push(`v.status IN (${validStatuses.map(() => '?').join(', ')})`);
    params.push(...validStatuses);
  }
  if (typeof input.fromDate === 'string' && input.fromDate.length > 0) {
    clauses.push('v.effective_date >= ?');
    params.push(input.fromDate.slice(0, 10));
  }
  if (typeof input.toDate === 'string' && input.toDate.length > 0) {
    clauses.push('v.effective_date <= ?');
    params.push(input.toDate.slice(0, 10));
  }
  let join = '';
  if (typeof input.itemId === 'string' && input.itemId.length > 0) {
    join = 'JOIN landed_cost_target t ON t.voucher_id = v.id AND t.workspace_id = v.workspace_id';
    clauses.push('t.item_id = ?');
    params.push(input.itemId);
  }

  const rows = ctx.store.db
    .prepare(
      `SELECT DISTINCT ${VOUCHER_COLUMNS.split(',').map((c) => `v.${c.trim()}`).join(', ')}
         FROM landed_cost_voucher v ${join} WHERE ${clauses.join(' AND ')}
        ORDER BY v.effective_date DESC, v.number DESC`,
    )
    .all(...params) as VoucherRow[];

  return ok({
    items: rows.map((v) => ({
      id: v.id,
      number: v.number,
      status: v.status,
      isEstimated: v.is_estimated === 1,
      currency: v.currency,
      totalCostMinor: v.total_cost_minor,
      allocationMethod: v.allocation_method,
      effectiveDate: v.effective_date,
      journalEntryId: v.journal_entry_id,
      trueUpOfVoucherId: v.true_up_of_voucher_id,
      evvNumber: v.evv_number,
    })),
    total: rows.length,
  });
}

/**
 * D211: how many vouchers `landedCostList({ status: statuses })` lists, as one COUNT over the same table,
 * status clause and tenant fence (the area figure is the `draft` vouchers still to allocate).
 */
export function countLandedCosts(ctx: WorkspaceContext, statuses: readonly string[]): number {
  if (statuses.length === 0) return 0;
  const row = ctx.store.db
    .prepare(`SELECT COUNT(*) AS n FROM landed_cost_voucher WHERE workspace_id = ? AND status IN (${statuses.map(() => '?').join(', ')})`)
    .get(ctx.workspaceId, ...statuses) as { n: number };
  return row.n;
}

export function landedCostGet(ctx: WorkspaceContext, input: { voucherId?: string }): Result {
  const capable = ctx.capabilities.assert(READ_CAP);
  if (!capable.ok) return capable;
  if (typeof input.voucherId !== 'string' || input.voucherId.length === 0) return err('invalid_input', { field: 'voucherId' });
  const v = readVoucher(ctx, input.voucherId);
  if (v === undefined) return err('not_found', { voucherId: input.voucherId });
  return ok(voucherPayload(ctx, v.id));
}
