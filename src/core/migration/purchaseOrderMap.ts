/**
 * D236 Einkauf (slice C2, ek-io-migrate, US-D02.76): the G10 `purchase_order` MAPPING. A switch from bexio takes the
 * OPEN purchase orders over, so goods still on the way arrive against an order; a closed order is history, never a
 * live order.
 *
 * CLEAN ROOM. The field names below are bexio's PUBLISHED API names for a purchase order (`/3.0/purchase_orders`, the
 * public reference at https://docs.bexio.com/, recorded in `docs/ux/benchmarks/_research-einkauf-raw.md` §3, source
 * B1): `document_nr`, `contact_id`, `currency_id`, `kb_item_status_id` (draft, open, partly, done, cancelled),
 * `title`, and on a position `type`, `article_id`, `text`, `amount`, `unit_price` (up to six decimals), `tax_id`,
 * `items_open_quantity`. No vendor code, UI or exported data was read; the test fixtures are invented.
 *
 * WHAT IT DOES. `planBexioPurchaseOrders` is PURE over the rows it is given (the API's JSON shape) and the operator's
 * maps (bexio contact, article and tax ids to TILL's, the G10 map answers): it returns a CSV in `po_import`'s own
 * column words (`order;supplier;item;description;qty;price;currency;tax_code`), so the commit goes through D02's
 * `po_import` (preview writes nothing; apply creates DRAFT orders through `poUpsert`, every PO rule and the VAT
 * chokepoint hold, idempotent by the file's hash). Only the OPEN quantity of an open or partly delivered order is
 * carried. Drafts, done and cancelled orders are returned as `history` (`includeDrafts` carries drafts as open).
 * Lines it cannot carry are returned in `skipped` with the reason, never dropped in silence.
 *
 * It reads and writes nothing in the store: the maps are inputs, so §H-TENANT is the `po_import` call's.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';

/** The bexio purchase-order statuses (the API's `kb_item_status_id` words). */
export const BEXIO_PO_STATUSES = ['draft', 'open', 'partly', 'done', 'cancelled'] as const;
export type BexioPoStatus = (typeof BEXIO_PO_STATUSES)[number];

/** The published bexio field each `po_import` column is read from. */
export const BEXIO_PURCHASE_ORDER_MAPPING: Readonly<Record<string, string>> = {
  order: 'document_nr',
  supplier: 'contact_id',
  currency: 'currency_id',
  item: 'positions[].article_id',
  description: 'positions[].text',
  qty: 'positions[].items_open_quantity (else positions[].amount)',
  price: 'positions[].unit_price',
  tax_code: 'positions[].tax_id',
};

/** The position kinds that carry a quantity (the rest are text, subtotals, page breaks and discounts). */
const CARRIED_POSITION_TYPES: ReadonlySet<string> = new Set(['article', 'custom', 'kb_position_article', 'kb_position_custom']);

export interface BexioPurchaseOrderPosition {
  type?: unknown;
  article_id?: unknown;
  text?: unknown;
  amount?: unknown;
  unit_price?: unknown;
  tax_id?: unknown;
  items_open_quantity?: unknown;
}

export interface BexioPurchaseOrder {
  document_nr?: unknown;
  contact_id?: unknown;
  currency_id?: unknown;
  kb_item_status_id?: unknown;
  title?: unknown;
  positions?: unknown;
}

export interface BexioPoMaps {
  /** bexio `contact_id` -> a TILL contact id or its exact name. */
  contacts?: Readonly<Record<string, string>>;
  /** bexio `article_id` -> a TILL item id, SKU or exact name. Unmapped: the line goes in as free text. */
  items?: Readonly<Record<string, string>>;
  /** bexio `tax_id` -> a TILL VAT code. Unmapped: no code (a registered book then refuses it in the preview). */
  taxes?: Readonly<Record<string, string>>;
  /** bexio `currency_id` -> an ISO code. Unmapped: the order takes the supplier's currency. */
  currencies?: Readonly<Record<string, string>>;
}

export interface BexioPoSkip {
  order: string;
  position: number | null;
  reason: 'no_number' | 'unknown_status' | 'unmapped_supplier' | 'position_kind' | 'nothing_open' | 'fractional_qty' | 'no_text' | 'bad_price';
}

export interface BexioPoHistory {
  order: string;
  status: string;
  supplier: string | null;
  title: string | null;
}

export interface BexioPoPlan {
  csv: string;
  counts: { orders: number; lines: number; history: number; skipped: number; roundedPrices: number };
  orders: string[];
  history: BexioPoHistory[];
  skipped: BexioPoSkip[];
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');

/** A bexio status word or id, normalised; null when it is none of the five. */
export function bexioPoStatus(v: unknown): BexioPoStatus | null {
  const s = str(v).toLowerCase();
  if ((BEXIO_PO_STATUSES as readonly string[]).includes(s)) return s as BexioPoStatus;
  if (s === 'partial' || s === 'partially') return 'partly';
  if (s === 'canceled') return 'cancelled';
  return null;
}

/** A decimal as a number, or null (accepts `12.5`, `"12.50"`, `"12,5"`). */
function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const t = str(v).replace(/['’\s]/g, '').replace(',', '.');
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
}

/** A CSV cell for `po_import` (semicolons): quoted when it holds a separator, a quote or a line break. */
function cellOut(v: string): string {
  return /[;"\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

/** Rappen, rounded once half up from a unit price of up to six decimals; and whether it was rounded. */
function rappenOf(price: number): { rappen: number; rounded: boolean } {
  const micro = Math.round(price * 1_000_000);
  const rappen = Math.round(micro / 10_000);
  return { rappen, rounded: rappen * 10_000 !== micro };
}

/** Plan the takeover of bexio purchase orders: open quantities as a `po_import` CSV, the rest as history. */
export function planBexioPurchaseOrders(rows: readonly BexioPurchaseOrder[], maps: BexioPoMaps = {}, opts: { includeDrafts?: boolean } = {}): BexioPoPlan {
  const lines: string[] = [];
  const history: BexioPoHistory[] = [];
  const skipped: BexioPoSkip[] = [];
  const orders: string[] = [];
  let roundedPrices = 0;
  const carried = new Set<BexioPoStatus>(opts.includeDrafts === true ? ['open', 'partly', 'draft'] : ['open', 'partly']);

  for (const row of rows) {
    const order = str(row.document_nr);
    if (order === '') {
      skipped.push({ order: '', position: null, reason: 'no_number' });
      continue;
    }
    const status = bexioPoStatus(row.kb_item_status_id);
    if (status === null) {
      skipped.push({ order, position: null, reason: 'unknown_status' });
      continue;
    }
    const contactKey = str(row.contact_id);
    const supplier = contactKey === '' ? null : (maps.contacts?.[contactKey] ?? null);
    if (!carried.has(status)) {
      history.push({ order, status, supplier, title: str(row.title) || null });
      continue;
    }
    if (supplier === null) {
      skipped.push({ order, position: null, reason: 'unmapped_supplier' });
      continue;
    }
    const currencyKey = str(row.currency_id);
    const currency = currencyKey === '' ? '' : (maps.currencies?.[currencyKey] ?? (/^[A-Za-z]{3}$/.test(currencyKey) ? currencyKey.toUpperCase() : ''));
    const positions = Array.isArray(row.positions) ? (row.positions as BexioPurchaseOrderPosition[]) : [];
    let carriedLines = 0;
    positions.forEach((p, index) => {
      const position = index + 1;
      const type = str(p.type).toLowerCase();
      if (type !== '' && !CARRIED_POSITION_TYPES.has(type)) {
        skipped.push({ order, position, reason: 'position_kind' });
        return;
      }
      const open = num(p.items_open_quantity) ?? (status === 'partly' ? null : num(p.amount));
      if (open === null || open <= 0) {
        skipped.push({ order, position, reason: 'nothing_open' });
        return;
      }
      if (!Number.isInteger(open)) {
        skipped.push({ order, position, reason: 'fractional_qty' });
        return;
      }
      const articleKey = str(p.article_id);
      const item = articleKey === '' ? '' : (maps.items?.[articleKey] ?? '');
      const text = str(p.text);
      if (item === '' && text === '') {
        skipped.push({ order, position, reason: 'no_text' });
        return;
      }
      let price = '';
      if (p.unit_price !== undefined && p.unit_price !== null && str(p.unit_price) !== '') {
        const n = num(p.unit_price);
        if (n === null || n < 0) {
          skipped.push({ order, position, reason: 'bad_price' });
          return;
        }
        const r = rappenOf(n);
        if (r.rounded) roundedPrices += 1;
        price = `${Math.floor(r.rappen / 100)}.${String(r.rappen % 100).padStart(2, '0')}`;
      }
      const taxKey = str(p.tax_id);
      const tax = taxKey === '' ? '' : (maps.taxes?.[taxKey] ?? '');
      lines.push([order, supplier, item, item === '' ? text : '', String(open), price, currency, tax].map(cellOut).join(';'));
      carriedLines += 1;
    });
    if (carriedLines > 0) orders.push(order);
  }

  const csv = ['order;supplier;item;description;qty;price;currency;tax_code', ...lines].join('\n');
  return {
    csv,
    counts: { orders: orders.length, lines: lines.length, history: history.length, skipped: skipped.length, roundedPrices },
    orders,
    history,
    skipped,
  };
}

const MAP_NAMES: ReadonlySet<string> = new Set(['contacts', 'items', 'taxes', 'currencies']);

/** The verb behind `migration_purchase_orders_plan`: checks the shapes, then plans. A read: it writes nothing. */
export function migrationPurchaseOrdersPlan(ctx: WorkspaceContext, input: { orders?: unknown; maps?: unknown; includeDrafts?: unknown }): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  if (!Array.isArray(input.orders) || input.orders.some((o) => o === null || typeof o !== 'object' || Array.isArray(o))) {
    return err('invalid_input', { field: 'orders' });
  }
  const maps = input.maps === undefined ? {} : input.maps;
  if (maps === null || typeof maps !== 'object' || Array.isArray(maps)) return err('invalid_input', { field: 'maps' });
  for (const [k, v] of Object.entries(maps as Record<string, unknown>)) {
    if (!MAP_NAMES.has(k)) return err('invalid_input', { field: `maps.${k}`, allowed: [...MAP_NAMES] });
    if (v === null || typeof v !== 'object' || Array.isArray(v) || Object.values(v as Record<string, unknown>).some((x) => typeof x !== 'string')) {
      return err('invalid_input', { field: `maps.${k}` });
    }
  }
  if (input.includeDrafts !== undefined && typeof input.includeDrafts !== 'boolean') return err('invalid_input', { field: 'includeDrafts' });
  const plan = planBexioPurchaseOrders(input.orders as BexioPurchaseOrder[], maps as BexioPoMaps, { includeDrafts: input.includeDrafts === true });
  return ok({ ...plan });
}
