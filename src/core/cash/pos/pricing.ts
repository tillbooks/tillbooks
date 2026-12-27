/**
 * D243 R04: pricing a counter sale's lines (ka-sale-quick, ka-sale-gross, ka-sale-discount, ka-sale-takeaway) and
 * turning them into the VAT lines of ONE balanced A02 entry.
 *
 * - The VAT code of a line: the line's own, else the item's `default_tax_code`, else `pos.default_tax_code`;
 *   with `pos.takeaway_toggle` on, a line of a take-away group takes the on-site or the take-away code. The RATE is
 *   never here: `computeLineTax` / `buildVatLineParts` resolve it from the code and the date through the A06 eras.
 * - A line's amount is `round(unit price x quantity)` less its discount. A SALE discount is spread over the lines in
 *   proportion to their amounts, the Rappen remainder by largest remainder in line order, so each rate group's VAT
 *   base is its discounted amount and the shares sum to the discount exactly.
 * - One VAT computation per (code, revenue account) group on the group's sum (Pattern P2, round once).
 */
import type { WorkspaceContext } from '../../context.js';
import { err } from '../../result.js';
import type { Err } from '../../result.js';
import { buildVatLineParts, computeLineTax, mirrorVatLine, NATURAL_IN_KINDS } from '../../vat/applyVat.js';
import type { VatJournalLine } from '../../vat/applyVat.js';
import { findAccountByNumber } from '../accounts.js';
import { cashSetting } from '../settings.js';
import { businessOf, roundDiv, settingOn, toMilli } from './shared.js';
import { resolvePrice } from '../../sales/priceLists.js';
import { ownPricePerStockUnit } from '../../sales/itemUnits.js';
import { baseCurrencyOf as baseCurrency, resolveFxRate } from '../../fx/rates.js';
import { convertMinor } from '../../fx/rateMath.js';
import type { VatGroupView } from './shared.js';

export interface PricedLine {
  position: number;
  itemId: string | null;
  description: string;
  quantityMilli: number;
  unitPriceMinor: number;
  lineDiscountMinor: number;
  saleDiscountMinor: number;
  amountMinor: number;
  taxCode: string | null;
  rateBp: number | null;
  revenueAccountId: string;
  trackStock: boolean;
  refundOfLineId: string | null;
}

interface ItemRow {
  id: string;
  name: string;
  default_unit_price_minor: number;
  /** The currency and the unit the price is stated in (`unit_price` null: the stock unit). */
  currency: string;
  unit: string | null;
  unit_price: string | null;
  default_tax_code: string | null;
  revenue_account_id: string | null;
  category_id: string | null;
  track_stock: number;
  archived: number;
  /** US-D00.10 (`active | draft`), read for `pos.price_source` = `resolver`. */
  status: string | null;
}

export function loadItem(ctx: WorkspaceContext, id: string): ItemRow | undefined {
  return ctx.store.db
    .prepare(
      'SELECT id, name, default_unit_price_minor, currency, unit, unit_price, default_tax_code, revenue_account_id, category_id, track_stock, archived, status FROM item WHERE workspace_id = ? AND id = ?',
    )
    .get(ctx.workspaceId, id) as ItemRow | undefined;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const isMinor = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** A discount: an amount in Rappen or a percentage (two decimals at most), resolved against `base`. */
function discountOf(raw: Record<string, unknown>, base: number, field: string): number | Err {
  const amount = raw['discountMinor'];
  const pct = raw['discountPercent'];
  if (amount !== undefined && pct !== undefined) return err('invalid_input', { field, reason: 'discountMinor or discountPercent, not both' });
  if (amount !== undefined) {
    if (!isMinor(amount) || amount > base) return err('invalid_input', { field: `${field}.discountMinor` });
    return amount;
  }
  if (pct !== undefined) {
    if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0 || pct > 100) return err('invalid_input', { field: `${field}.discountPercent` });
    const bp = Math.round(pct * 100);
    if (Math.abs(bp - pct * 100) > 1e-6) return err('invalid_input', { field: `${field}.discountPercent`, reason: 'two decimals at most' });
    return roundDiv(base * bp, 10000);
  }
  return 0;
}

const hasDiscount = (raw: Record<string, unknown>): boolean => raw['discountMinor'] !== undefined || raw['discountPercent'] !== undefined;

/** Spread `total` over `weights` proportionally; the remainder by largest remainder, ties in order. */
export function spread(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum === 0 || total === 0) return weights.map(() => 0);
  const exact = weights.map((w) => (total * w) / sum);
  const base = exact.map((x) => Math.floor(x));
  let rest = total - base.reduce((a, b) => a + b, 0);
  const order = exact.map((x, i) => ({ i, frac: x - Math.floor(x) })).sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const o of order) {
    if (rest <= 0) break;
    base[o.i] = (base[o.i] ?? 0) + 1;
    rest -= 1;
  }
  return base;
}

/** Whether a VAT code exists and may sit on a sale (an output, zero-rated, exempt or not-taxable code). */
export function checkSaleCode(ctx: WorkspaceContext, code: string | null, date: string, field: string): { rateBp: number | null } | Err {
  if (code === null) return { rateBp: null };
  const probe = computeLineTax(ctx, { amountMinor: 10000, amountIsGross: true, taxCode: code, supplyDate: date });
  if (!probe.ok) return { ...probe, field } as Err;
  const kind = probe['kind'] as string;
  if (kind !== 'none' && !NATURAL_IN_KINDS.has(kind)) return err('tax_code_not_for_sale', { field, taxCode: code, kind });
  return { rateBp: kind === 'none' ? null : (probe['rateBp'] as number) };
}

export interface PriceContext {
  date: string;
  priceMode: 'gross' | 'net';
  consumption: 'onsite' | 'takeaway' | null;
  vatRegistered: boolean;
  /** D00 US-D00.55: the sale's contact, whose price list the resolver reads under `pos.price_source` = `resolver`. */
  contactId?: string | null;
}

/**
 * D00 US-D00.55: an item's NET price for a till line, per stock unit (the till sells pieces) and in the book's
 * currency. `pos.price_source` = `item` (default) reads the item's own price; `resolver` reads `price_resolve` (the
 * contact's list, its segment, the item's price) and refuses a draft item (`item_draft`). Either way a price in
 * another currency is refused `pos_currency_unsupported` unless `pos.currency` = `convert` (the day's rate, A22).
 */
function itemNetPrice(ctx: WorkspaceContext, item: ItemRow, pc: PriceContext, field: string): number | Err {
  if (String(cashSetting<string>(ctx, 'pos.price_source')) !== 'resolver') {
    const own = ownPricePerStockUnit(ctx, item, pc.date);
    if (!own.ok) return { ...own, field: `${field}.itemId` } as Err;
    return inBookCurrency(ctx, item, own.priceMinor, item.currency, pc, field);
  }
  if (item.status === 'draft') return err('item_draft', { field: `${field}.itemId`, itemId: item.id });
  const priced = resolvePrice(ctx, { itemId: item.id, contactId: pc.contactId ?? null, at: pc.date });
  if (!priced.ok) return { ...priced, field: `${field}.itemId` } as Err;
  const p = priced as unknown as { priceMinor: number; currency: string };
  return inBookCurrency(ctx, item, p.priceMinor, p.currency, pc, field);
}

/** A price in the book's currency: itself, or per `pos.currency` refused (default) or converted at the day's rate. */
function inBookCurrency(ctx: WorkspaceContext, item: ItemRow, priceMinor: number, currency: string, pc: PriceContext, field: string): number | Err {
  if (currency === baseCurrency(ctx)) return priceMinor;
  if (String(cashSetting<string>(ctx, 'pos.currency')) !== 'convert') {
    return err('pos_currency_unsupported', { field: `${field}.itemId`, itemId: item.id, currency, setting: 'pos.currency' });
  }
  const rate = resolveFxRate(ctx, { currency, date: pc.date });
  if (!rate.ok) return { ...rate, field: `${field}.itemId` } as Err;
  return convertMinor(priceMinor, rate.resolved.rateScaled);
}

/** The fallback revenue account (`pos.revenue_account`), or a refusal when the chart has no such account. */
export function defaultRevenueAccount(ctx: WorkspaceContext): string | Err {
  const number = String(cashSetting<string>(ctx, 'pos.revenue_account'));
  const acc = findAccountByNumber(ctx, number);
  if (acc === undefined || acc.archived === 1 || acc.type !== 'income') return err('account_not_found', { setting: 'pos.revenue_account', number });
  return acc.id;
}

/**
 * Price the input lines of a sale. Refusals name the field (`lines[i].<field>`). The sale discount is applied
 * after the line discounts.
 */
export function priceSaleLines(ctx: WorkspaceContext, rawLines: unknown, rawSale: Record<string, unknown>, pc: PriceContext): PricedLine[] | Err {
  if (!Array.isArray(rawLines) || rawLines.length === 0) return err('empty_sale', { field: 'lines' });
  if (rawLines.length > 500) return err('invalid_input', { field: 'lines', reason: 'at most 500 lines' });
  const discountOn = settingOn(ctx, 'pos.discount');
  if (!discountOn && hasDiscount(rawSale)) return err('setting_off', { setting: 'pos.discount', field: 'discountMinor' });
  const takeaway = settingOn(ctx, 'pos.takeaway_toggle') && pc.consumption !== null;
  const takeawayGroups = new Set(
    String(cashSetting<string>(ctx, 'pos.takeaway_categories'))
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  );
  const fallbackCode = String(cashSetting<string>(ctx, 'pos.default_tax_code'));
  const onsiteCode = String(cashSetting<string>(ctx, 'pos.takeaway_code_onsite'));
  const takeawayCode = String(cashSetting<string>(ctx, 'pos.takeaway_code_takeaway'));
  let fallbackRevenue: string | Err | undefined;

  const out: PricedLine[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i] as unknown;
    const field = `lines[${i}]`;
    if (!isObj(raw)) return err('invalid_input', { field });
    if (!discountOn && hasDiscount(raw)) return err('setting_off', { setting: 'pos.discount', field: `${field}.discountMinor` });
    let item: ItemRow | undefined;
    if (raw['itemId'] !== undefined && raw['itemId'] !== null) {
      if (!isStr(raw['itemId'])) return err('invalid_input', { field: `${field}.itemId` });
      item = loadItem(ctx, raw['itemId']);
      if (item === undefined) return err('not_found', { field: `${field}.itemId`, itemId: raw['itemId'] });
      if (item.archived === 1) return err('item_archived', { field: `${field}.itemId`, itemId: item.id });
    }
    const description = isStr(raw['description']) ? raw['description'].trim() : item?.name;
    if (description === undefined) return err('invalid_input', { field: `${field}.description`, reason: 'an item or a description' });
    if (description.length > 200) return err('invalid_input', { field: `${field}.description` });
    const qty = toMilli(raw['quantity'] ?? 1);
    if (qty === null) return err('invalid_input', { field: `${field}.quantity` });

    // The VAT code: the line's, the item's, the default; then the take-away rule for a group line.
    let code: string | null;
    if (raw['taxCode'] !== undefined && raw['taxCode'] !== null) {
      if (!isStr(raw['taxCode'])) return err('invalid_input', { field: `${field}.taxCode` });
      code = raw['taxCode'];
    } else {
      code = item?.default_tax_code ?? fallbackCode;
    }
    if (takeaway) {
      const eligible = item !== undefined ? item.category_id !== null && takeawayGroups.has(item.category_id) : raw['takeawayEligible'] === true;
      if (eligible) code = pc.consumption === 'takeaway' ? takeawayCode : onsiteCode;
    }
    if (!pc.vatRegistered) code = null;
    // D00 US-D00.55 (c), decision 5 of round 2: in a VAT-registered book a line whose code resolves to nothing is
    // refused, never sold at 0 % (a repair, no setting). Typing `none` on the line is the per-call override.
    if (pc.vatRegistered && (code === null || code.trim() === '')) {
      return err('tax_code_required', { field: `${field}.taxCode`, reason: 'a VAT-registered book: the line needs a VAT code, or none' });
    }
    const checked = checkSaleCode(ctx, code, pc.date, `${field}.taxCode`);
    if ('ok' in checked) return checked;

    // The unit price: typed, or the item's (stored net) brought to gross in a gross sale.
    let unit: number;
    if (raw['unitPriceMinor'] !== undefined) {
      if (!isMinor(raw['unitPriceMinor'])) return err('invalid_input', { field: `${field}.unitPriceMinor` });
      unit = raw['unitPriceMinor'];
    } else if (item !== undefined) {
      const net = itemNetPrice(ctx, item, pc, field);
      if (typeof net !== 'number') return net;
      unit = net;
      if (pc.priceMode === 'gross' && code !== null) {
        const g = computeLineTax(ctx, { amountMinor: unit, amountIsGross: false, taxCode: code, supplyDate: pc.date });
        if (!g.ok) return { ...g, field: `${field}.taxCode` } as Err;
        unit = g['grossMinor'] as number;
      }
    } else {
      return err('invalid_input', { field: `${field}.unitPriceMinor` });
    }
    const base = roundDiv(unit * qty, 1000);
    const lineDiscount = discountOf(raw, base, field);
    if (typeof lineDiscount !== 'number') return lineDiscount;

    let revenue: string;
    if (item?.revenue_account_id) {
      revenue = item.revenue_account_id;
    } else {
      fallbackRevenue ??= defaultRevenueAccount(ctx);
      if (typeof fallbackRevenue !== 'string') return fallbackRevenue;
      revenue = fallbackRevenue;
    }
    out.push({
      position: i + 1,
      itemId: item?.id ?? null,
      description,
      quantityMilli: qty,
      unitPriceMinor: unit,
      lineDiscountMinor: lineDiscount,
      saleDiscountMinor: 0,
      amountMinor: base - lineDiscount,
      taxCode: code,
      rateBp: checked.rateBp,
      revenueAccountId: revenue,
      trackStock: item?.track_stock === 1,
      refundOfLineId: null,
    });
  }
  const afterLines = out.reduce((a, l) => a + l.amountMinor, 0);
  const saleDiscount = discountOf(rawSale, afterLines, 'discount');
  if (typeof saleDiscount !== 'number') return saleDiscount;
  if (saleDiscount > 0) {
    const shares = spread(saleDiscount, out.map((l) => l.amountMinor));
    out.forEach((l, i) => {
      l.saleDiscountMinor = shares[i] ?? 0;
      l.amountMinor -= l.saleDiscountMinor;
    });
  }
  return out;
}

export interface VatBuild {
  /** The revenue and VAT lines of the entry (credit side for a sale, debit side for a refund). */
  lines: VatJournalLine[];
  groups: VatGroupView[];
  totalMinor: number;
}

/**
 * The entry's revenue and VAT lines for priced lines, one VAT computation per (code, revenue account) group.
 * `refund` mirrors them onto the debit side (a refund reduces revenue and VAT); `supplyDate` prices a refund at
 * its sale's date.
 */
export function buildSaleVat(ctx: WorkspaceContext, lines: readonly PricedLine[], priceMode: 'gross' | 'net', opts: { refund: boolean; supplyDate: string | null }): VatBuild | Err {
  const groups = new Map<string, { code: string | null; account: string; amount: number }>();
  for (const l of lines) {
    const key = `${l.taxCode ?? ''}|${l.revenueAccountId}`;
    const g = groups.get(key) ?? { code: l.taxCode, account: l.revenueAccountId, amount: 0 };
    g.amount += l.amountMinor;
    groups.set(key, g);
  }
  const out: VatJournalLine[] = [];
  const views = new Map<string, VatGroupView>();
  let total = 0;
  for (const g of groups.values()) {
    if (g.amount === 0) continue;
    let own: VatJournalLine[];
    let gross: number;
    let net: number;
    let tax: number;
    let rateBp: number | null = null;
    if (g.code === null) {
      own = [{ account: g.account, credit: g.amount }];
      gross = g.amount;
      net = g.amount;
      tax = 0;
    } else {
      const computed = computeLineTax(ctx, { amountMinor: g.amount, amountIsGross: priceMode === 'gross', taxCode: g.code, supplyDate: opts.supplyDate });
      if (!computed.ok) return computed as Err;
      rateBp = computed['kind'] === 'none' ? null : (computed['rateBp'] as number);
      try {
        const parts = buildVatLineParts(ctx, {
          revenueOrExpenseAccount: g.account,
          amountMinor: g.amount,
          amountIsGross: priceMode === 'gross',
          taxCode: g.code,
          direction: 'output',
          ...(opts.supplyDate !== null ? { supplyDate: opts.supplyDate } : {}),
        });
        own = parts.own;
        gross = parts.counter.amountMinor;
      } catch (e) {
        return err('vat_lines_failed', { taxCode: g.code, reason: String((e as Error).message ?? e) });
      }
      net = computed['netMinor'] as number;
      tax = computed['taxMinor'] as number;
    }
    total += gross;
    out.push(...(opts.refund ? own.map((l) => mirrorVatLine(l)) : own));
    const vkey = `${g.code ?? ''}`;
    const prev = views.get(vkey);
    views.set(vkey, {
      taxCode: g.code,
      rateBp,
      grossMinor: (prev?.grossMinor ?? 0) + gross,
      netMinor: (prev?.netMinor ?? 0) + net,
      taxMinor: (prev?.taxMinor ?? 0) + tax,
    });
  }
  return { lines: out, groups: [...views.values()], totalMinor: total };
}

export const isVatRegistered = (ctx: WorkspaceContext, day: string): boolean => businessOf(ctx, day).registered;
