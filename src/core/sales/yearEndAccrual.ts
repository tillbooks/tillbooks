/**
 * D235 W1 (D03 US-D03.34, row acct-accrual; owner decision 24.11.2026): the year-end Abgrenzung of goods delivered by
 * the closing date and not yet invoiced ("Ertrag noch nicht fakturiert", OR Art. 958b Abs. 1).
 *
 * A READ, the `recurring_year_end_accruals` shape (`src/core/recurring/yearEnd.ts`): it proposes, A38 creates and
 * posts. Each proposal carries the ready `accrual_create` input (A38's own verb, `src/core/accruals/accrual.ts`),
 * so what the person saw is what A38 drafts, and A38 reverses the posted Abgrenzung on the day after the closing
 * date itself. Nothing is written here and nothing is posted.
 *
 *  - Per order line: the quantity delivered by the closing date (Lieferscheine shipped on or before it and not
 *    reversed by then; a line delivered at confirm, a service line, counts from its confirm day) minus the quantity
 *    on POSTED invoices dated on or before it and not cancelled by then (net of credit notes dated by then), at the
 *    line's net unit price. Every document is read as it stood at the closing date (D235 critic r3 M1, MINOR 6).
 *    Net, no VAT code: under the agreed method the tax arises with the invoice (never 2200).
 *  - A charge line (shipping, packing) is never accrued (D235 critic r3 M2, coordinator decision): conservative, the
 *    charge is income once invoiced.
 *  - One proposal per order and revenue account (the account the line's invoice would book: the item's own, else
 *    `invoices.default_revenue_account`), kind `accrued_income`, on `sales_orders.year_end_accrual_account`
 *    (1300 by default, A38's `balanceAccount`).
 *  - A draft or cancelled order proposes nothing. An order on hold is still proposed: what it delivered is
 *    delivered (`onHold` says so). A foreign-currency order is listed under `skipped`: an A38 accrual is a
 *    base-currency posting (§H-FX, v1).
 *  - Idempotent: the `accrual_create` key is `sales-order-year-end:<closingDate>:<orderId>:<account>:<amountMinor>`,
 *    so a second run and a second create replay the same draft; a proposal already drafted names it in `accrualId`.
 *    The amount is in the key (D235 critic r3 MINOR 4). ONE accrual per order, account and period (critic r4
 *    MAJOR 2): a draft or posted accrual with the same `sourceRef` and period end is answered in `existingAccrual`,
 *    and then no second one is offered (`accrualCreate: null`); at another amount it is `staleAccrual`, to be
 *    discarded (a draft) or reversed (posted) and re-accrued by hand. A discarded or reversed one blocks nothing.
 *
 * `sales_orders.year_end_accrual` = `off` (default; OR Art. 958b Abs. 2 lets a small book skip the Abgrenzung)
 * answers no proposals. Every read is scoped to `ctx.workspaceId` (§H-TENANT). Rappen integers throughout.
 *
 * The verb is gated `read_books` (an accounting read). The order lines (their descriptions, quantities and unit
 * prices) are sales data `sales_order_get` reads under `read_sales`, so they are answered only to a caller who also
 * holds `read_sales` (the C01 deals precedent, d608e67df): without it every proposal carries `lines: []` and the
 * answer `linesOmitted: true`, and the accrual figures alone stay.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { revenueAccountFor } from './invoice.js';
import { isContainer } from './containerDeposits.js';
import { standsErased } from './erasedContacts.js';
import { bookDayOf, throughDayUtc } from '../time/day.js';
import { sumLinks, type LinkQty } from './orderInvoiceLink.js';
import { NOTHING, ceilMilli, isMore, lessExact, valueOf, whole, type Exact } from './unitMath.js';
import { partAsAgreed, type BilledSoFar } from './lineAmount.js';
import { discountOf } from './lineDiscount.js';

export interface SoYearEndAccrualProposal {
  salesOrderId: string;
  orderNumber: string;
  onHold: boolean;
  kind: 'accrued_income';
  /** The balance account the post debits (`sales_orders.year_end_accrual_account`). */
  balanceAccount: string;
  contraAccount: string;
  amountMinor: number;
  lines: { soLineId: string; description: string | null; openQtyMilli: number; unitPriceMinor: number; netMinor: number }[];
  /** The A38 accrual (draft or posted) this proposal already made at the same amount, or null. */
  accrualId: string | null;
  /** The draft or posted A38 accrual for this order, account and period end, whatever its amount (critic r4 MAJOR 2). */
  existingAccrual: { id: string; amountMinor: number; status: 'draft' | 'posted' } | null;
  /**
   * `existingAccrual` when its amount differs from this proposal (D235 critic r3 MINOR 4, r4 MAJOR 2): the order
   * changed since; a draft is discarded and a posted one reversed on the Abgrenzungen screen, then re-accrued by hand.
   */
  staleAccrual: { id: string; amountMinor: number } | null;
  /** The ready A38 input, or null when an accrual for this order and period already exists (never a second one). */
  accrualCreate: {
    kind: 'accrued_income';
    periodEnd: string;
    amountMinor: number;
    contraAccount: string;
    balanceAccount: string;
    description: string;
    sourceRef: string;
    idempotencyKey: string;
  } | null;
}

export type SoYearEndAccrualsOk = {
  setting: 'off' | 'propose';
  closingDate: string;
  balanceAccount: string;
  proposals: SoYearEndAccrualProposal[];
  /** `accruals`, on `contact_erased` alone: the live accruals of the order that no proposal names. */
  skipped: {
    salesOrderId: string;
    orderNumber: string;
    reason: 'foreign_currency' | 'no_revenue_account' | 'contact_erased';
    accruals?: { id: string; amountMinor: number; status: 'draft' | 'posted' }[];
  }[];
  totalMinor: number;
  /** True when the caller lacks `read_sales`, so the order lines were left out of every proposal. */
  linesOmitted: boolean;
};

const isIsoDate = (v: unknown): v is string =>
  typeof v === 'string' &&
  /^\d{4}-\d{2}-\d{2}$/.test(v) &&
  !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) &&
  new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;

interface OrderRow {
  id: string;
  number: string;
  currency: string;
  contact_id: string;
  order_date: string;
  confirmed_at: string | null;
  on_hold: number | null;
}

interface LineRow {
  id: string;
  item_id: string | null;
  description: string | null;
  unit_price_rappen: number;
  delivered_qty: number;
  unit_num: number | null;
  unit_den: number | null;
  discount_kind: string | null;
  discount_value: number | null;
  discount_qty: number | null;
}

function accountNumberOf(ctx: WorkspaceContext, accountId: string): string | undefined {
  const row = ctx.store.db.prepare('SELECT number FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, accountId) as
    | { number: string }
    | undefined;
  return row?.number;
}

/**
 * The quantity (thousandths) of a line delivered by the closing date, as it stood then (D235 critic r3 MINOR 6): a
 * Lieferschein reversed after the closing date still counts as delivered at it, and so does one line of it (US-D03.40).
 */
function deliveredBy(ctx: WorkspaceContext, order: OrderRow, line: LineRow, closingDate: string): number {
  const notes = ctx.store.db
    .prepare(
      `SELECT COUNT(*) AS n,
              COALESCE(SUM(CASE WHEN (dn.status = 'issued' OR (dn.status = 'reversed' AND dn.reversed_at >= ?))
                                 AND (dl.reversed_at IS NULL OR dl.reversed_at >= ?)
                                 AND COALESCE(dn.shipped_on, substr(dn.issued_at, 1, 10)) <= ? THEN dl.qty ELSE 0 END), 0) AS qty
         FROM dn_line dl
         JOIN delivery_note dn ON dn.workspace_id = dl.workspace_id AND dn.id = dl.delivery_note_id
        WHERE dl.workspace_id = ? AND dl.so_line_id = ? AND dn.status IN ('issued', 'reversed')`,
    )
    // `reversed_at` is an instant: reversed after the closing date is on or after the start of the next BOOK day
    // (engine-book-day; the return movement is dated on that book day too, critic r3 R3-A4).
    .get(throughDayUtc(ctx, closingDate), throughDayUtc(ctx, closingDate), closingDate, ctx.workspaceId, line.id) as { n: number; qty: number };
  if (notes.n > 0) return notes.qty;
  // No Lieferschein: a line delivered at confirm (a service line). It counts from the confirm day.
  const day = order.confirmed_at !== null ? bookDayOf(ctx, order.confirmed_at) : order.order_date;
  return day <= closingDate ? line.delivered_qty : 0;
}

/**
 * The quantity (thousandths) of a line on POSTED invoices dated on or before the closing date, minus posted credit
 * notes dated by then, each as it stood at the closing date (D235 critic r3 M1): a document cancelled after it still
 * counts while its reversal entry is dated after the closing date, and a credit note dated after it reduces nothing.
 */
function invoicedBy(ctx: WorkspaceContext, line: LineRow, closingDate: string): BilledSoFar {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.qty, l.net_minor AS net, d.type = 'credit_note' AS credit, COALESCE(dl.quantity_milli, 0) AS quantityMilli, dl.item_id AS itemId, dl.unit_num AS unitNum, dl.unit_den AS unitDen FROM so_line_invoice l
         JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.invoice_id
         LEFT JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.id = l.invoice_line_id
        WHERE l.workspace_id = ? AND l.so_line_id = ? AND d.posted_entry_id IS NOT NULL
          AND d.issue_date IS NOT NULL AND d.issue_date <= ?
          AND (d.status <> 'cancelled' OR EXISTS (
                SELECT 1 FROM journal_entry r
                 WHERE r.workspace_id = d.workspace_id AND r.reverses_entry_id = d.posted_entry_id AND r.date > ?))`,
    )
    .all(ctx.workspaceId, line.id, closingDate, closingDate) as (LinkQty & { net: number | null })[];
  return { qty: sumLinks(rows, { itemId: line.item_id, unitNum: line.unit_num, unitDen: line.unit_den }), netMinor: rows.reduce((n, r) => n + (r.net ?? 0), 0) };
}

/**
 * The exact quantity of a line that invoices dated AFTER the closing date bill, less what was credited on those same
 * invoices. A credit note against an invoice of the year says nothing about them.
 */
function billedAfter(ctx: WorkspaceContext, line: LineRow, closingDate: string): Exact {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.qty, d.type = 'credit_note' AS credit, COALESCE(dl.quantity_milli, 0) AS quantityMilli, dl.item_id AS itemId, dl.unit_num AS unitNum, dl.unit_den AS unitDen FROM so_line_invoice l
         JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.invoice_id
         LEFT JOIN document o ON o.workspace_id = d.workspace_id AND o.id = d.credited_document_id
         LEFT JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.id = l.invoice_line_id
        WHERE l.workspace_id = ? AND l.so_line_id = ? AND d.posted_entry_id IS NOT NULL AND d.status <> 'cancelled'
          AND COALESCE(o.issue_date, d.issue_date) > ?`,
    )
    .all(ctx.workspaceId, line.id, closingDate) as LinkQty[];
  return sumLinks(rows, { itemId: line.item_id, unitNum: line.unit_num, unitDen: line.unit_den });
}

export function salesOrderYearEndAccruals(ctx: WorkspaceContext, input: { closingDate?: unknown }): Result<SoYearEndAccrualsOk> {
  if (!isIsoDate(input.closingDate)) return err('invalid_input', { field: 'closingDate' });
  const closingDate = input.closingDate;
  const setting = getSetting<string>(ctx, 'sales_orders.year_end_accrual') === 'propose' ? 'propose' : 'off';
  const balanceAccount = String(getSetting<string>(ctx, 'sales_orders.year_end_accrual_account') ?? '1300');
  const linesOmitted = !ctx.capabilities.assert('read_sales').ok;
  const out: SoYearEndAccrualsOk = { setting, closingDate, balanceAccount, proposals: [], skipped: [], totalMinor: 0, linesOmitted };
  if (setting === 'off') return ok<SoYearEndAccrualsOk>(out);
  const base = baseCurrencyOf(ctx);

  const orders = ctx.store.db
    .prepare(
      `SELECT id, number, currency, contact_id, order_date, confirmed_at, on_hold FROM sales_order
        WHERE workspace_id = ? AND status NOT IN ('draft', 'cancelled') AND order_date <= ?
        ORDER BY order_date, number`,
    )
    .all(ctx.workspaceId, closingDate) as OrderRow[];
  const lineStmt = ctx.store.db.prepare(
    // D235 critic r3 M2 (coordinator decision): a charge line (shipping, packing) is left out entirely, conservative.
    'SELECT id, item_id, description, unit_price_rappen, delivered_qty, unit_num, unit_den, discount_kind, discount_value, discount_qty FROM so_line WHERE workspace_id = ? AND sales_order_id = ? AND ancillary = 0 ORDER BY sort',
  );
  // Critic r4 MAJOR 2: the one live (draft or posted) accrual of this order, account and period, whatever its amount.
  const existingStmt = ctx.store.db.prepare(
    `SELECT id, amount_minor, status FROM accrual
      WHERE workspace_id = ? AND source_ref = ? AND period_end = ? AND status IN ('draft', 'posted')
      ORDER BY rowid DESC LIMIT 1`,
  );
  // Critic r5: a retired (discarded or reversed) accrual keeps its key, and accrual_create replays a key whatever its
  // state, so each retirement moves the proposal to a fresh key; a live row still replays under its own.
  const retiredStmt = ctx.store.db.prepare(
    `SELECT COUNT(*) AS n FROM accrual
      WHERE workspace_id = ? AND source_ref = ? AND period_end = ? AND status IN ('discarded', 'reversed')`,
  );

  // The live accruals of an order on accounts that no proposal names.
  const liveStmt = ctx.store.db.prepare(
    `SELECT id, amount_minor AS amountMinor, status, source_ref AS ref FROM accrual
      WHERE workspace_id = ? AND substr(source_ref, 1, length(?)) = ? AND period_end = ? AND status IN ('draft', 'posted')
      ORDER BY rowid`,
  );

  for (const order of orders) {
    const byAccount = new Map<string, SoYearEndAccrualProposal['lines']>();
    let missingAccount = false;
    // An erased customer is billed nothing more: only what an invoice after the closing date bills is accrued.
    const erased = standsErased(ctx, order.contact_id);
    let neverBilled = false;
    for (const line of lineStmt.all(ctx.workspaceId, order.id) as LineRow[]) {
      // The amount from the exact quantity: a thousandth of a pallet of 2400 is 2.4 pieces of revenue.
      const billed = invoicedBy(ctx, line, closingDate);
      const delivered = lessExact(whole(deliveredBy(ctx, order, line, closingDate)), billed.qty);
      let open = delivered;
      if (erased && isMore(delivered, NOTHING)) {
        const billedLater = billedAfter(ctx, line, closingDate);
        if (isMore(delivered, billedLater)) {
          if (!isContainer(ctx, line.item_id)) neverBilled = true;
          open = billedLater;
        }
      }
      if (!isMore(open, NOTHING)) continue;
      // D04.3a: with a discount, what the open part adds to what was billed by then. The ordered quantity is not asked.
      const discount = discountOf(line);
      const netMinor = discount === null ? valueOf(open, line.unit_price_rappen) : partAsAgreed({ unitPriceMinor: line.unit_price_rappen, discount }, billed, open);
      if (netMinor <= 0) continue;
      // A deposit is a debt, not earned by the delivery (J02 US-J02.10).
      if (isContainer(ctx, line.item_id)) continue;
      const accountId = revenueAccountFor(ctx, line);
      const number = accountId === undefined ? undefined : accountNumberOf(ctx, accountId);
      if (number === undefined) {
        missingAccount = true;
        continue;
      }
      const list = byAccount.get(number) ?? [];
      list.push({ soLineId: line.id, description: line.description, openQtyMilli: ceilMilli(open), unitPriceMinor: line.unit_price_rappen, netMinor });
      byAccount.set(number, list);
    }
    if (neverBilled) {
      const prefix = `sales_order:${order.id}:`;
      const live = liveStmt.all(ctx.workspaceId, prefix, prefix, closingDate) as { id: string; amountMinor: number; status: 'draft' | 'posted'; ref: string }[];
      const accruals = live.filter((a) => !byAccount.has(a.ref.slice(prefix.length))).map(({ id, amountMinor, status }) => ({ id, amountMinor, status }));
      out.skipped.push({ salesOrderId: order.id, orderNumber: order.number, reason: 'contact_erased', accruals });
    }
    if (byAccount.size === 0 && !missingAccount) continue;
    if (order.currency !== base) {
      out.skipped.push({ salesOrderId: order.id, orderNumber: order.number, reason: 'foreign_currency' });
      continue;
    }
    if (missingAccount) out.skipped.push({ salesOrderId: order.id, orderNumber: order.number, reason: 'no_revenue_account' });
    for (const [contraAccount, lines] of byAccount) {
      const amountMinor = lines.reduce((sum, l) => sum + l.netMinor, 0);
      const ref = `sales_order:${order.id}:${contraAccount}`;
      const scope = `sales-order-year-end:${closingDate}:${order.id}:${contraAccount}`;
      const retired = (retiredStmt.get(ctx.workspaceId, ref, closingDate) as { n: number }).n;
      const idempotencyKey = `${scope}:${amountMinor}${retired === 0 ? '' : `:r${retired}`}`;
      const existing = existingStmt.get(ctx.workspaceId, ref, closingDate) as { id: string; amount_minor: number; status: 'draft' | 'posted' } | undefined;
      const same = existing !== undefined && existing.amount_minor === amountMinor;
      out.proposals.push({
        salesOrderId: order.id,
        orderNumber: order.number,
        onHold: order.on_hold === 1,
        kind: 'accrued_income',
        balanceAccount,
        contraAccount,
        amountMinor,
        lines: linesOmitted ? [] : lines,
        accrualId: same ? existing.id : null,
        existingAccrual: existing === undefined ? null : { id: existing.id, amountMinor: existing.amount_minor, status: existing.status },
        staleAccrual: existing === undefined || same ? null : { id: existing.id, amountMinor: existing.amount_minor },
        accrualCreate: existing !== undefined ? null : {
          kind: 'accrued_income',
          periodEnd: closingDate,
          amountMinor,
          contraAccount,
          balanceAccount,
          description: `Abgrenzung Auftrag ${order.number}, geliefert, noch nicht verrechnet`,
          sourceRef: ref,
          idempotencyKey,
        },
      });
      out.totalMinor += amountMinor;
    }
  }
  return ok<SoYearEndAccrualsOk>(out);
}
