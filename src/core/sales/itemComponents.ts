/**
 * D00 S4a (US-D00.18): SETS on quotes and invoices, without stock. A set is one item sold as one line at its own
 * price; its components are listed in `item_component` (an item with at least one row is a set). The one writer is
 * `item_components_set`; the one VAT test is `checkSetLine`, and every `set_*` refusal comes from it.
 *
 * THE LAW (MWSTG Art. 19 Abs. 2, MWST-Info 04 Ziff. 4.2.1 and 4.2.1.3, ESTV print of 06.02.2025, VERIFIED in the
 * D00 spec): supplies of the same VAT treatment are summed; a combination takes the treatment of the predominant
 * supply only when that supply is at least 70 % of the total; below that no uniform treatment is possible. The
 * 70/30 rule does not apply to exempt supplies that cannot be opted, so a taxable-led set with an exempt component
 * is refused. The basis is recorded ("mit geeigneten Aufzeichnungen zu dokumentieren") and component prices are
 * never shown to the customer (the Gesamtentgelt condition): `set_basis` is internal only.
 *
 * ONE FUNCTION, ONE MOMENT. `checkSetLine` runs:
 *  - at `item_components_set` (at today, with the set's own code), refusing there;
 *  - inside the invoice issue transaction (`buildInvoicePosting`, the path A12 auto-issue shares), refusing there and
 *    writing `document_line.set_basis` when it passes;
 *  - as a preview (`item_components_set` with `dryRun`, optionally with a line's code and date), never refusing.
 * A credit note mirrors the posted invoice line and is never re-checked.
 *
 * THE TEST, per S4 decided: the treatment key is `output:<effective rate bp at the supply date>` for an output code
 * (a custom rate keys on its stored rate), `zero` and `exempt`. Each component counts at its single price
 * `default_unit_price_minor` times its quantity, read directly (never `resolvePrice`, which refuses archived items).
 * A component quantity is in the component's STOCK unit, and its price may be stated per another unit (a box of 12,
 * `items.units` on): `weighComponents` is the ONE place that brings the price to the stock unit, as an exact fraction
 * over a common denominator, never rounded. So the 70 % test stays exact integer arithmetic: part x 100 >= threshold x
 * total (`judgeShares`). A price unit without a factor is refused `set_component_price_unit`. No dated prices or tiers
 * until S2.
 *
 * §H-TENANT: every read and write is scoped to `ctx.workspaceId`; a foreign item is `not_found`.
 */

import type { WorkspaceContext } from '../context.js';
import { bookToday } from './documentNumbering.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { effectiveRateBp } from '../vat/applyVat.js';
import { methodOn } from '../vat/saldoGenerations.js';
import { vatRegisteredOn } from '../vat/needsTaxCode.js';
import { isValidRateDate } from '../vat/rateEras.js';
import { guardItemPrices } from './priceGuard.js';
import { priceUnitFactor } from './itemUnits.js';
import type { UnitFactor } from './itemUnits.js';
import { valueChanged } from './itemExpected.js';
import { taxedByFlatRate } from '../vat/flatRate.js';

/**
 * The predominance threshold, a DATED statutory constant (Art. 19 Abs. 2: 70 %). The 55 % consultation
 * (05.12.2025 to 19.03.2026) has no Botschaft yet; a change in force gets a new row here, never a literal elsewhere.
 */
export const SET_PREDOMINANCE_THRESHOLDS: readonly { validFrom: string; percent: number }[] = [{ validFrom: '2010-01-01', percent: 70 }];

/** The threshold in force on `day` (the last row starting on or before it; the first row before any). */
export function predominanceThresholdOn(day: string): number {
  let percent = SET_PREDOMINANCE_THRESHOLDS[0]!.percent;
  for (const row of SET_PREDOMINANCE_THRESHOLDS) if (row.validFrom <= day) percent = row.percent;
  return percent;
}

/** The export code a set line may carry without the test when every component is a product (Art. 23). */
export const EXPORT_CODE = 'EXPORT0';
/** At most this many components per set. */
export const SET_COMPONENTS_MAX = 100;
/** Component code kinds that are purchase-side: never on a sale (`set_component_wrong_direction`). */
const PURCHASE_KINDS: ReadonlySet<string> = new Set(['input', 'reverse_charge', 'import']);

export interface SetComponent {
  itemId: string;
  quantityMilli: number;
}

/** One component as the basis records it. */
export interface SetBasisComponent {
  itemId: string;
  name: string;
  kind: string | null;
  quantityMilli: number;
  /** The stored price, per `priceUnit` when that is named, else per stock unit. */
  unitPriceMinor: number;
  /** Named only when the price is stated for another unit than the stock unit: one `priceUnit` is num/den stock units. */
  priceUnit?: string;
  priceUnitNum?: number;
  priceUnitDen?: number;
  /**
   * The price per stock unit x quantityMilli, in Rappen-milli. Exact, except that a price unit whose conversion leaves
   * a fraction is recorded to the nearest Rappen-milli; the test itself compares the exact fraction.
   */
  amountMilli: number;
  taxCode: string | null;
  treatment: string | null;
}

/** The recorded basis (`document_line.set_basis`, JSON). */
export interface SetBasis {
  /**
   * 2 since 22.12.2026: every component weighs its price per STOCK unit. A stored basis of version 1 was judged with
   * the price as it stood, whatever unit it was for; `scripts/check-set-vat-basis.mjs` looks at those alone.
   */
  version: 2;
  setItemId: string;
  supplyDate: string;
  currency: string;
  thresholdPercent: number;
  lineTaxCode: string | null;
  lineTreatment: string | null;
  /** The treatment that reaches the threshold, or null when the test was skipped. */
  predominant: string | null;
  /** Why the VAT test did not run: the workspace is not VAT-registered, or an export of products only. */
  skipped: 'not_registered' | 'export_products' | null;
  totalMilli: number;
  shares: Record<string, number>;
  components: SetBasisComponent[];
}

export type SetCheckOk = { basis: SetBasis };

/** What one component weighs: its stored price, the unit that price is for (as a factor), and its quantity in stock units. */
export interface SetPart {
  unitPriceMinor: number;
  quantityMilli: number;
  factor: UnitFactor;
}

/** The exact weights of the parts, over one common denominator, with their recorded (nearest Rappen-milli) figures. */
export interface SetWeights {
  exact: bigint[];
  exactTotal: bigint;
  amountMilli: number[];
  totalMilli: number;
  toMilli: (exact: bigint) => number;
}

function gcdBig(a: bigint, b: bigint): bigint {
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
}

/**
 * THE one basis of a set's components: price per stock unit x quantity. One price unit is num/den stock units, so the
 * price per stock unit is price x den / num. The fractions are brought to one denominator and stay exact.
 */
export function weighComponents(parts: readonly SetPart[]): SetWeights {
  let common = 1n;
  for (const p of parts) {
    const num = BigInt(p.factor.num);
    common = (common / gcdBig(common, num)) * num;
  }
  const exact = parts.map((p) => BigInt(p.unitPriceMinor) * BigInt(p.quantityMilli) * BigInt(p.factor.den) * (common / BigInt(p.factor.num)));
  const exactTotal = exact.reduce((a, b) => a + b, 0n);
  const toMilli = (x: bigint): number => Number((x * 2n + common) / (common * 2n));
  return { exact, exactTotal, amountMilli: exact.map(toMilli), totalMilli: toMilli(exactTotal), toMilli };
}

/** The shares per treatment and the treatment that reaches the threshold, or why none may lead the set. */
export function judgeShares(
  weights: SetWeights,
  treatments: readonly string[],
  thresholdPercent: number,
): { shares: Record<string, number>; predominant: string | null; refusal: 'set_exempt_component' | 'set_mixed_vat' | null } {
  const exact = new Map<string, bigint>();
  treatments.forEach((t, i) => exact.set(t, (exact.get(t) ?? 0n) + weights.exact[i]!));
  const shares: Record<string, number> = {};
  for (const [t, x] of exact) shares[t] = weights.toMilli(x);
  const reaches = (share: bigint): boolean => share * 100n >= BigInt(thresholdPercent) * weights.exactTotal;
  const exemptShare = exact.get('exempt') ?? 0n;
  if (exemptShare > 0n && !reaches(exemptShare)) return { shares, predominant: null, refusal: 'set_exempt_component' };
  const predominant = [...exact.keys()].find((key) => reaches(exact.get(key)!)) ?? null;
  return { shares, predominant, refusal: predominant === null ? 'set_mixed_vat' : null };
}

interface ItemRow {
  id: string;
  name: string;
  default_unit_price_minor: number;
  currency: string;
  default_tax_code: string | null;
  kind: string | null;
  archived: number;
  track_stock: number;
}

function readItem(ctx: WorkspaceContext, itemId: string): ItemRow | undefined {
  return ctx.store.db
    .prepare(
      'SELECT id, name, default_unit_price_minor, currency, default_tax_code, kind, archived, track_stock FROM item WHERE workspace_id = ? AND id = ?',
    )
    .get(ctx.workspaceId, itemId) as ItemRow | undefined;
}

function tableExists(ctx: WorkspaceContext, table: string): boolean {
  return ctx.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
}

/** The stored components of a set, in position order (empty for an item that is not a set). */
export function readComponents(ctx: WorkspaceContext, setItemId: string): SetComponent[] {
  return (
    ctx.store.db
      .prepare('SELECT component_item_id, quantity_milli FROM item_component WHERE workspace_id = ? AND set_item_id = ? ORDER BY position, id')
      .all(ctx.workspaceId, setItemId) as { component_item_id: string; quantity_milli: number }[]
  ).map((r) => ({ itemId: r.component_item_id, quantityMilli: r.quantity_milli }));
}

/** True when the item has components (it is a set). */
export function isSetItem(ctx: WorkspaceContext, itemId: string): boolean {
  return (
    ctx.store.db.prepare('SELECT 1 AS x FROM item_component WHERE workspace_id = ? AND set_item_id = ? LIMIT 1').get(ctx.workspaceId, itemId) !==
    undefined
  );
}

/** True when the item is a component of some set. */
function isComponentOfASet(ctx: WorkspaceContext, itemId: string): string | null {
  const row = ctx.store.db
    .prepare('SELECT set_item_id FROM item_component WHERE workspace_id = ? AND component_item_id = ? LIMIT 1')
    .get(ctx.workspaceId, itemId) as { set_item_id: string } | undefined;
  return row?.set_item_id ?? null;
}

function codeRow(ctx: WorkspaceContext, code: string): { kind: string; rate_bp: number } | undefined {
  return ctx.store.db
    .prepare('SELECT kind, rate_bp FROM tax_code WHERE workspace_id = ? AND code = ? ORDER BY valid_from DESC LIMIT 1')
    .get(ctx.workspaceId, code) as { kind: string; rate_bp: number } | undefined;
}

/** The treatment key of a sale code at the supply date, or null when the code is not a sale treatment. */
function treatmentOf(code: { kind: string; rate_bp: number }, supplyDate: string): string | null {
  if (code.kind === 'output') return `output:${effectiveRateBp('output', code.rate_bp, supplyDate)}`;
  if (code.kind === 'zero') return 'zero';
  if (code.kind === 'exempt') return 'exempt';
  return null;
}

export interface CheckSetLineInput {
  setItemId: string;
  /** The LINE's code (S1 lets a line carry an explicit one). */
  taxCode: string | null;
  /** The line's supply date (line, else document, else the issue date). */
  supplyDate: string;
  /** The components to judge; the stored ones when omitted. */
  components?: readonly SetComponent[];
}

/**
 * THE SET TEST. Returns the basis, or the first `set_*` refusal. It reads only (§H-TENANT) and never writes.
 */
export function checkSetLine(ctx: WorkspaceContext, input: CheckSetLineInput): Result<SetCheckOk> {
  const set = readItem(ctx, input.setItemId);
  if (set === undefined) return err('not_found', { itemId: input.setItemId });
  if (!isValidRateDate(input.supplyDate)) return err('invalid_date', { field: 'supplyDate', supplyDate: String(input.supplyDate) });
  const supplyDate = input.supplyDate.slice(0, 10);
  const components = input.components ?? readComponents(ctx, input.setItemId);
  const thresholdPercent = predominanceThresholdOn(supplyDate);

  const basis: SetBasis = {
    version: 2,
    setItemId: set.id,
    supplyDate,
    currency: set.currency,
    thresholdPercent,
    lineTaxCode: input.taxCode,
    lineTreatment: null,
    predominant: null,
    skipped: null,
    totalMilli: 0,
    shares: {},
    components: [],
  };

  // Structure first (it holds whatever the VAT position): every component exists here and is in the set's currency.
  const rows: { component: SetComponent; item: ItemRow }[] = [];
  const parts: SetPart[] = [];
  for (const component of components) {
    const item = readItem(ctx, component.itemId);
    if (item === undefined) return err('not_found', { itemId: component.itemId, field: 'components' });
    if (item.currency !== set.currency) {
      return err('set_component_currency', { itemId: item.id, componentCurrency: item.currency, setCurrency: set.currency });
    }
    const priced = priceUnitFactor(ctx, item.id, supplyDate);
    if (priced.factor === undefined) {
      return err('set_component_price_unit', {
        itemId: item.id,
        name: item.name,
        unit: priced.unit,
        stockUnit: priced.stockUnit,
        reason: `the price of "${item.name}" is per ${priced.unit}, and that unit has no factor to its stock unit ${priced.stockUnit ?? '(none)'}: give the item the factor (item_unit_set), or state its price per stock unit (update_item patch { unitPrice: null, defaultUnitPriceMinor })`,
      });
    }
    const factor = priced.factor;
    rows.push({ component, item });
    parts.push({ unitPriceMinor: item.default_unit_price_minor, quantityMilli: component.quantityMilli, factor });
    basis.components.push({
      itemId: item.id,
      name: item.name,
      kind: item.kind,
      quantityMilli: component.quantityMilli,
      unitPriceMinor: item.default_unit_price_minor,
      ...(priced.unit !== null && priced.unit !== priced.stockUnit ? { priceUnit: priced.unit, priceUnitNum: factor.num, priceUnitDen: factor.den } : {}),
      amountMilli: 0,
      taxCode: item.default_tax_code,
      treatment: null,
    });
  }
  const weights = weighComponents(parts);
  basis.totalMilli = weights.totalMilli;
  weights.amountMilli.forEach((amount, i) => {
    basis.components[i]!.amountMilli = amount;
  });
  if (weights.exactTotal <= 0n) return err('set_zero_total', { itemId: set.id, reason: 'the components sum to zero: there is no share to test' });

  const { method } = methodOn(ctx, supplyDate);
  if (!vatRegisteredOn(ctx, supplyDate)) {
    basis.skipped = 'not_registered';
    return ok({ basis });
  }
  // The set test is not yet checked for a flat rate (MWST-Info Saldosteuersätze): sets are refused.
  if (taxedByFlatRate(method)) {
    return err('set_saldo_unchecked', { itemId: set.id, method, reason: 'sets are refused under the Saldosteuersatz method until its rule is checked' });
  }

  // The line's code: a set line always carries one while VAT-registered.
  const lineCode = typeof input.taxCode === 'string' && input.taxCode.length > 0 && input.taxCode !== 'none' ? input.taxCode : null;
  if (lineCode === null) return err('set_vat_not_predominant', { itemId: set.id, taxCode: input.taxCode, reason: 'a set line needs a VAT code' });

  // EXPORT0 skips the test only when every component is a product (a null kind is not a product).
  if (lineCode === EXPORT_CODE && rows.every((r) => r.item.kind === 'product')) {
    basis.skipped = 'export_products';
    basis.lineTreatment = 'zero';
    return ok({ basis });
  }

  for (const [i, { item }] of rows.entries()) {
    const code = item.default_tax_code;
    if (code === null || code === '' || code === 'none') return err('set_component_untaxed', { itemId: item.id, taxCode: code });
    const row = codeRow(ctx, code);
    if (row === undefined) return err('set_component_untaxed', { itemId: item.id, taxCode: code, reason: 'the component code is unknown' });
    if (PURCHASE_KINDS.has(row.kind)) return err('set_component_wrong_direction', { itemId: item.id, taxCode: code, kind: row.kind });
    const treatment = treatmentOf(row, supplyDate);
    if (treatment === null) return err('set_component_untaxed', { itemId: item.id, taxCode: code, kind: row.kind });
    if (code === EXPORT_CODE && item.kind !== 'product') return err('set_export_service', { itemId: item.id, taxCode: code, kind: item.kind });
    basis.components[i]!.treatment = treatment;
  }

  const judged = judgeShares(weights, basis.components.map((c) => c.treatment as string), thresholdPercent);
  basis.shares = judged.shares;
  if (judged.refusal === 'set_exempt_component') {
    return err('set_exempt_component', {
      itemId: set.id,
      thresholdPercent,
      reason: 'a set led by taxable supplies may not contain an exempt component (MI04 Ziff. 4.2.1.3)',
      basis,
    });
  }
  const predominant = judged.predominant;
  if (predominant === null) {
    return err('set_mixed_vat', { itemId: set.id, thresholdPercent, reason: 'no treatment reaches the threshold: the components cannot share one code', basis });
  }
  basis.predominant = predominant;

  const lineRow = codeRow(ctx, lineCode);
  const lineTreatment = lineRow === undefined ? null : treatmentOf(lineRow, supplyDate);
  basis.lineTreatment = lineTreatment;
  if (lineTreatment !== predominant) {
    return err('set_vat_not_predominant', { itemId: set.id, taxCode: lineCode, lineTreatment, expected: predominant, basis });
  }
  return ok({ basis });
}

/** True while an unissued document line, an open order line or a live A12 template refers to the set. */
export function setInUse(ctx: WorkspaceContext, setItemId: string): { documents: number; orderLines: number; templates: number } {
  const documents = (
    ctx.store.db
      .prepare(
        `SELECT COUNT(*) AS n FROM document_line l JOIN document d ON d.id = l.document_id AND d.workspace_id = l.workspace_id
          WHERE l.workspace_id = ? AND l.item_id = ?
            AND (d.status = 'draft' OR (d.type IN ('quote', 'order') AND d.status IN ('issued', 'sent', 'accepted', 'confirmed')))`,
      )
      .get(ctx.workspaceId, setItemId) as { n: number }
  ).n;
  const orderLines = tableExists(ctx, 'so_line')
    ? (
        ctx.store.db
          .prepare(
            `SELECT COUNT(*) AS n FROM so_line l JOIN sales_order o ON o.id = l.sales_order_id AND o.workspace_id = l.workspace_id
              WHERE l.workspace_id = ? AND l.item_id = ? AND o.status NOT IN ('cancelled', 'invoiced')`,
          )
          .get(ctx.workspaceId, setItemId) as { n: number }
      ).n
    : 0;
  const templates = tableExists(ctx, 'recurring_schedule')
    ? (
        ctx.store.db
          .prepare(
            `SELECT COUNT(*) AS n FROM recurring_schedule s
              WHERE s.workspace_id = ? AND s.status <> 'ended'
                AND EXISTS (SELECT 1 FROM json_each(s.lines_json) j WHERE json_extract(j.value, '$.itemId') = ?)`,
          )
          .get(ctx.workspaceId, setItemId) as { n: number }
      ).n
    : 0;
  return { documents, orderLines, templates };
}

function hasStockHistory(ctx: WorkspaceContext, itemId: string): boolean {
  if (!tableExists(ctx, 'stock_movement')) return false;
  return ctx.store.db.prepare('SELECT 1 AS x FROM stock_movement WHERE workspace_id = ? AND item_id = ? LIMIT 1').get(ctx.workspaceId, itemId) !== undefined;
}

/** `set_not_stockable` for `update_item`: a set never takes `track_stock`. Null when the patch may pass. */
export function setStockProblem(ctx: WorkspaceContext, itemId: string, nextTrackStock: boolean): Result | null {
  if (nextTrackStock && isSetItem(ctx, itemId)) return err('set_not_stockable', { itemId, reason: 'a set moves no stock itself; its components do (S4b)' });
  return null;
}

export interface ItemComponentsSetInput {
  itemId: string;
  /** The whole new list; [] makes the item an ordinary item again. Omitted only with `dryRun` (judge the stored list). */
  components?: readonly SetComponent[];
  /** US-D00.72: the whole list the caller saw, in its order; [] for none. Absent: nothing is compared. */
  expected?: unknown;
  /** Judge without writing: the check's answer is returned, never refused. */
  dryRun?: boolean;
  /** dryRun only: the line's code to judge (default: the set's own code). */
  taxCode?: string | null;
  /** dryRun only: the line's supply date (default: today). */
  supplyDate?: string;
  idempotencyKey?: string;
}

export type ItemComponentsSetOk = {
  itemId: string;
  components: SetComponent[];
  isSet: boolean;
  /** The VAT test's answer: the basis when it passes, else the refusal (dryRun only; a write refuses instead). */
  check: { ok: true; basis: SetBasis } | { ok: false; error: string; detail: Record<string, unknown> } | null;
  dryRun: boolean;
  changed: boolean;
};

function shapeProblem(input: ItemComponentsSetInput): Result | null {
  if (typeof input.itemId !== 'string' || input.itemId.length === 0) return err('invalid_input', { field: 'itemId' });
  if (input.components === undefined) {
    return input.dryRun === true ? null : err('invalid_input', { field: 'components', reason: 'the whole list of components ([] to clear)' });
  }
  if (!Array.isArray(input.components)) return err('invalid_input', { field: 'components' });
  if (input.components.length > SET_COMPONENTS_MAX) return err('invalid_input', { field: 'components', max: SET_COMPONENTS_MAX });
  const seen = new Set<string>();
  for (const [index, c] of input.components.entries()) {
    if (typeof c !== 'object' || c === null || typeof c.itemId !== 'string' || c.itemId.length === 0) {
      return err('invalid_input', { field: 'components', index, reason: 'each component names its itemId' });
    }
    if (!Number.isInteger(c.quantityMilli) || c.quantityMilli <= 0) {
      return err('invalid_quantity', { field: 'quantityMilli', index, quantityMilli: c.quantityMilli, reason: 'an integer above 0 (1000 = one unit)' });
    }
    if (seen.has(c.itemId)) return err('invalid_input', { field: 'components', index, itemId: c.itemId, reason: 'each component appears once; raise its quantity instead' });
    seen.add(c.itemId);
  }
  if (input.taxCode !== undefined && input.taxCode !== null && typeof input.taxCode !== 'string') return err('invalid_input', { field: 'taxCode' });
  if (input.supplyDate !== undefined && !isValidRateDate(input.supplyDate)) return err('invalid_date', { field: 'supplyDate' });
  return expectedShape(input.expected);
}

function expectedShape(expected: unknown): Err | null {
  if (expected === undefined) return null;
  const refuse = (more: Record<string, unknown> = {}): Err => err('invalid_input', { field: 'expected', reason: 'the components you saw, [{ itemId, quantityMilli }]; an empty list for none', ...more });
  if (!Array.isArray(expected)) return refuse();
  for (const [index, c] of expected.entries()) {
    if (typeof c !== 'object' || c === null || typeof c.itemId !== 'string' || !Number.isInteger(c.quantityMilli)) return refuse({ index });
    const unknown = Object.keys(c).find((k) => k !== 'itemId' && k !== 'quantityMilli');
    if (unknown !== undefined) return refuse({ field: unknown, in: 'expected', index });
  }
  return null;
}

/** US-D00.72: refused when the list that stands is neither the one the caller saw nor the one this call leaves. */
function movedList(setItemId: string, stored: readonly SetComponent[], input: ItemComponentsSetInput): Err | null {
  if (input.expected === undefined) return null;
  const saw = input.expected as SetComponent[];
  if (sameList(stored, saw) || (input.components !== undefined && sameList(stored, input.components))) return null;
  return valueChanged({ itemId: setItemId }, [{ field: 'components', expected: saw, now: stored }]);
}

/** US-D00.72: what `expected` refuses before a draft is filed. Everything else is judged when the write runs, as before. */
export function setComponentsExpectedProblem(ctx: WorkspaceContext, input: ItemComponentsSetInput): Err | null {
  const shape = expectedShape(input.expected);
  if (shape || input.expected === undefined || typeof input.itemId !== 'string' || readItem(ctx, input.itemId) === undefined) return shape;
  return movedList(input.itemId, readComponents(ctx, input.itemId), input);
}

/** Leaves the memo's transaction, so a list that moved is never the remembered answer of the key. */
class ListMoved extends Error {
  constructor(readonly result: Err) {
    super('value_changed');
  }
}

function sameList(a: readonly SetComponent[], b: readonly SetComponent[]): boolean {
  return a.length === b.length && a.every((c, i) => c.itemId === b[i]!.itemId && c.quantityMilli === b[i]!.quantityMilli);
}

/**
 * `item_components_set`: replace a set's components, or judge them (`dryRun`). The refusals, in order:
 * `not_found` (the item or a component, also a foreign one), `set_cycle` (the set itself as a component),
 * `set_nested` (a component that is a set, or the item is itself another set's component), `set_not_stockable`
 * (the item tracks stock or has stock history), `set_in_use` (an unissued line, an open order line or a live A12
 * template refers to the set and the list changes), then the VAT test at today with the set's own code.
 * `expected` (US-D00.72) is compared under the lock right after the item is found, and after the replay of the key.
 */
export function setItemComponents(ctx: WorkspaceContext, input: ItemComponentsSetInput): Result<ItemComponentsSetOk> {
  const shape = shapeProblem(input);
  if (shape) return shape as Result<ItemComponentsSetOk>;
  const run = (): Result<ItemComponentsSetOk> => {
    const set = readItem(ctx, input.itemId);
    if (set === undefined) return err('not_found', { itemId: input.itemId });
    const stored = readComponents(ctx, set.id);
    const moved = movedList(set.id, stored, input);
    if (moved) {
      if (input.dryRun === true) return moved;
      throw new ListMoved(moved);
    }
    const next = input.components === undefined ? stored : input.components.map((c) => ({ itemId: c.itemId, quantityMilli: c.quantityMilli }));
    // The Art. 19 test's day when the call names none: the book's day (sales-book-day), never the UTC day.
    const today = bookToday(ctx);

    for (const c of next) {
      if (c.itemId === set.id) return err('set_cycle', { itemId: set.id, reason: 'a set cannot contain itself' });
      if (readItem(ctx, c.itemId) === undefined) return err('not_found', { itemId: c.itemId, field: 'components' });
      if (isSetItem(ctx, c.itemId)) return err('set_nested', { itemId: c.itemId, reason: 'a component cannot be a set (one level)' });
    }

    if (input.dryRun === true) {
      const judged = next.length === 0 ? null : checkSetLine(ctx, {
        setItemId: set.id,
        taxCode: input.taxCode !== undefined ? input.taxCode : set.default_tax_code,
        supplyDate: input.supplyDate ?? today,
        components: next,
      });
      const check: ItemComponentsSetOk['check'] =
        judged === null
          ? null
          : judged.ok
            ? { ok: true, basis: judged.basis }
            : (() => {
                const { ok: _ok, error, ...detail } = judged;
                void _ok;
                return { ok: false as const, error, detail };
              })();
      return ok({ itemId: set.id, components: next, isSet: next.length > 0, check, dryRun: true, changed: !sameList(stored, next) });
    }

    if (sameList(stored, next)) {
      return ok({ itemId: set.id, components: stored, isSet: stored.length > 0, check: null, dryRun: false, changed: false });
    }
    if (next.length > 0) {
      const parent = isComponentOfASet(ctx, set.id);
      if (parent !== null) return err('set_nested', { itemId: set.id, setItemId: parent, reason: 'this item is a component of another set' });
      if (set.track_stock === 1 || hasStockHistory(ctx, set.id)) {
        return err('set_not_stockable', { itemId: set.id, reason: 'an item that tracks stock or has stock history cannot become a set' });
      }
    }
    const use = setInUse(ctx, set.id);
    if (use.documents + use.orderLines + use.templates > 0) {
      return err('set_in_use', { itemId: set.id, ...use, reason: 'an unissued document, an open order or a live recurring template uses this set; its components cannot change under it' });
    }
    let basis: SetBasis | null = null;
    if (next.length > 0) {
      const judged = checkSetLine(ctx, { setItemId: set.id, taxCode: set.default_tax_code, supplyDate: today, components: next });
      if (!judged.ok) return judged as Result<ItemComponentsSetOk>;
      basis = judged.basis;
    }
    ctx.store.db.prepare('DELETE FROM item_component WHERE workspace_id = ? AND set_item_id = ?').run(ctx.workspaceId, set.id);
    const insert = ctx.store.db.prepare(
      'INSERT INTO item_component (id, workspace_id, set_item_id, component_item_id, quantity_milli, position, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const at = ctx.clock.now();
    for (const [i, c] of next.entries()) insert.run(ctx.ids.next('icomp'), ctx.workspaceId, set.id, c.itemId, c.quantityMilli, i + 1, at);
    // One A03 audit row per write of a set's list (integration critic, MINOR): the list decides the set's VAT code on
    // later invoices, so who changed it and when stays on record. The item_component rows hold the list itself.
    ctx.audit.record({ entityKind: 'item_component', entityId: set.id, action: 'update', actor: ctx.actor, at });
    return ok({
      itemId: set.id,
      components: next,
      isSet: next.length > 0,
      check: basis === null ? null : { ok: true as const, basis },
      dryRun: false,
      changed: true,
    });
  };
  if (input.dryRun === true) return run();
  // Security review 20.12.2026: a set's components make its price; under items.price.approval the outcome check holds.
  const write = (): Result<ItemComponentsSetOk> => ctx.store.tx(() => guardItemPrices(ctx, { itemIds: [input.itemId], partIds: (input.components ?? []).map((c) => c.itemId) }, run) as Result<ItemComponentsSetOk>);
  try {
    if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
      return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'item_components_set', write);
    }
    return write();
  } catch (e) {
    if (e instanceof ListMoved) return e.result;
    throw e;
  }
}

/**
 * The issue's half (called by `buildInvoicePosting` inside the issue transaction): for every line whose item is a
 * set, run the test at the line's supply date with the line's code and stamp `set_basis`; the first refusal names
 * the line's position and aborts the issue (no number, no entry). A line that is not a set is untouched.
 */
export function stampSetBases(
  ctx: WorkspaceContext,
  lines: readonly { id: string; position: number; item_id: string | null; tax_code: string | null; supplyDate: string }[],
): Result {
  for (const line of lines) {
    if (typeof line.item_id !== 'string' || !isSetItem(ctx, line.item_id)) continue;
    const judged = checkSetLine(ctx, { setItemId: line.item_id, taxCode: line.tax_code, supplyDate: line.supplyDate });
    if (!judged.ok) {
      const { ok: _ok, error, ...detail } = judged;
      void _ok;
      return err(error, { ...detail, position: line.position, line: line.position });
    }
    ctx.store.db
      .prepare('UPDATE document_line SET set_basis = ? WHERE workspace_id = ? AND id = ?')
      .run(JSON.stringify(judged.basis), ctx.workspaceId, line.id);
  }
  return ok();
}
