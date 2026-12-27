/**
 * A05 US-A05.7 (`vat-change`, lane erp-vat, 23.12.2026): what a new VAT rate touches in what is still open.
 *
 * A PURE READ. It takes a day and the rates that hold from it, and lists the offers, invoices, orders, Serien and Mandate that
 * reach that day. It changes no line, no rate and no setting: the engine prices every line by its Leistungsdatum already
 * (`effectiveRateBp`), so the list is for the person who has promised a price or a sum including VAT.
 *
 * THE RATES. A day the rate table knows (`VAT_RATE_ERAS`) brings its own rates; a rate the caller names replaces it; everything
 * else stays as it is the day before. `PROPOSED_RATE_ERAS` is not read here: a proposal is not law.
 *
 * NOTHING IS GUESSED (rule 21). A line without a Leistungsdatum is listed as `no_date`, never sorted into before or after. A
 * period across the day is `spans` and carries no tax difference, because the book does not hold how it splits. An invoice
 * draft without a date is left out: it takes the day it is issued.
 *
 * §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { workDayOf } from '../time/day.js';
import { seriesReaching } from '../recurring/recurring.js';
import { mandatesReaching } from '../retainers/retainers.js';
import { acceptedSelectionOf } from '../sales/acceptedLines.js';
import { lineGross, partAsAgreed } from '../sales/lineAmount.js';
import { discountOf, netOfSaid, type DiscountColumns } from '../sales/lineDiscount.js';
import { billedSoFar } from '../sales/orderDiscount.js';
import { whole } from '../sales/unitMath.js';
import { classifyRate, effectiveRateBp } from './applyVat.js';
import type { RateClass } from './applyVat.js';
import { givenBackSql } from '../sales/creditLine.js';
import { isValidRateDate, toIsoDay, VAT_RATE_ERAS, vatRatesOn } from './rateEras.js';

/** `order` is the document (A10), `sales_order` the order with its own positions (D03), as everywhere (`ConversionTarget`). */
export const RATE_CHANGE_KINDS = ['quote', 'invoice', 'order', 'sales_order', 'series', 'mandate'] as const;
export type RateChangeKind = (typeof RATE_CHANGE_KINDS)[number];

/** `from_change`: performed on or after the day. `spans`: its period runs across the day. `no_date`: the book holds no day. */
export const RATE_CHANGE_REASONS = ['from_change', 'spans', 'no_date'] as const;
export type RateChangeReason = (typeof RATE_CHANGE_REASONS)[number];

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;

export interface VatRateChangeInput {
  effectiveFrom?: unknown;
  normalBp?: unknown;
  reducedBp?: unknown;
  accommodationBp?: unknown;
  limit?: unknown;
}

export interface RateChangeRow {
  kind: RateChangeKind;
  id: string;
  /** The document's number, the name of a Serie or Mandat, or null (a draft). */
  label: string | null;
  status: string;
  contactId: string | null;
  contactName: string | null;
  reason: RateChangeReason;
  /** The first and last day the row stands for, as far as the book holds them. */
  from: string | null;
  to: string | null;
  taxCode: string;
  oldRateBp: number;
  newRateBp: number;
  currency: string;
  /** The net amount of the lines concerned; for a Serie and a Mandat, of the first period that reaches the day. */
  netMinor: number;
  /** What the tax rises or falls by if all of it is performed from the day on; null when a period runs across it. */
  taxDifferenceMinor: number | null;
}

interface Rates {
  normal: number;
  reduced: number;
  accommodation: number;
}

function dayBefore(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) - 86_400_000).toISOString().slice(0, 10);
}

/** Round half away from zero, as every tax figure here (`applyVat.ts`, Pattern P2). */
function taxOf(netMinor: number, rateBp: number): number {
  const n = netMinor * rateBp;
  return Math.sign(n) * Math.floor((Math.abs(n) + 5000) / 10_000);
}

function contactNames(ctx: WorkspaceContext): (id: string | null) => string | null {
  const read = ctx.store.db.prepare('SELECT name FROM contact WHERE workspace_id = ? AND id = ?');
  const known = new Map<string, string | null>();
  return (id) => {
    if (id === null) return null;
    if (!known.has(id)) known.set(id, (read.get(ctx.workspaceId, id) as { name: string } | undefined)?.name ?? null);
    return known.get(id) ?? null;
  };
}

/** Where a line stands to the day, or null when it is performed before it. */
function reasonOf(day: string, start: string | null, end: string | null): RateChangeReason | null {
  if (start === null) return end !== null && end < day ? null : 'no_date';
  if (start >= day) return 'from_change';
  return end !== null && end >= day ? 'spans' : null;
}

interface Piece {
  taxCode: string | null | undefined;
  netMinor: number;
  start: string | null;
  end: string | null;
}

/** `vat_rate_change`: the open records a new rate reaches, and nothing written. */
export function vatRateChange(ctx: WorkspaceContext, input: VatRateChangeInput): Result {
  const today = workDayOf(ctx, ctx.clock.now());
  const now = vatRatesOn(today);
  const current = now === null ? null : { normalBp: now.normalBp, reducedBp: now.reducedBp, accommodationBp: now.accommodationBp };
  let day: string;
  if (input.effectiveFrom === undefined || input.effectiveFrom === null) {
    const next = VAT_RATE_ERAS.find((e) => e.effectiveFrom > today);
    // No day named and no change on the table: nothing to list, and the answer says so.
    if (next === undefined) return ok({ change: null, currentRates: current, rows: [], total: 0, counts: countsOf([]) });
    day = next.effectiveFrom;
  } else {
    if (typeof input.effectiveFrom !== 'string' || !isValidRateDate(input.effectiveFrom)) {
      return err('invalid_date', { field: 'effectiveFrom', effectiveFrom: String(input.effectiveFrom) });
    }
    day = toIsoDay(input.effectiveFrom);
    if (day <= today) return err('invalid_input', { field: 'effectiveFrom', reason: 'not_in_the_future', effectiveFrom: day, today });
  }

  const before = vatRatesOn(dayBefore(day));
  const table = vatRatesOn(day);
  if (before === null || table === null) return err('rate_era_unknown', { supplyDate: day });
  const oldRates: Rates = { normal: before.normalBp, reduced: before.reducedBp, accommodation: before.accommodationBp };
  const newRates: Rates = { normal: table.normalBp, reduced: table.reducedBp, accommodation: table.accommodationBp };
  let named = before.effectiveFrom !== table.effectiveFrom;
  for (const [field, cls] of [['normalBp', 'normal'], ['reducedBp', 'reduced'], ['accommodationBp', 'accommodation']] as const) {
    const given = input[field];
    if (given === undefined || given === null) continue;
    named = true;
    if (typeof given !== 'number' || !Number.isSafeInteger(given) || given < 0 || given > 10_000) {
      return err('invalid_input', { field, reason: 'basis points, 0 to 10000 (850 is 8.5%)' });
    }
    newRates[cls] = given;
  }
  // Nothing to compare is no «nothing is touched».
  if (!named) return err('invalid_input', { field: 'normalBp', reason: 'no_rate_given', effectiveFrom: day });
  let limit = DEFAULT_LIMIT;
  if (input.limit !== undefined && input.limit !== null) {
    if (typeof input.limit !== 'number' || !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > MAX_LIMIT) {
      return err('invalid_input', { field: 'limit', reason: `1 to ${MAX_LIMIT}` });
    }
    limit = input.limit;
  }

  // The sales codes whose rate moves on the day. A rate of the company's own names no class and never moves by itself.
  const moves = new Map<string, { oldRateBp: number; newRateBp: number }>();
  const codes = ctx.store.db
    .prepare("SELECT code, kind, rate_bp FROM tax_code WHERE workspace_id = ? AND kind = 'output'")
    .all(ctx.workspaceId) as { code: string; kind: string; rate_bp: number }[];
  for (const c of codes) {
    const cls: RateClass | null = classifyRate(c.rate_bp);
    if (cls === null || oldRates[cls] === newRates[cls]) continue;
    moves.set(c.code, { oldRateBp: effectiveRateBp(c.kind, c.rate_bp, dayBefore(day)), newRateBp: newRates[cls] });
  }

  const nameOf = contactNames(ctx);
  const rows: RateChangeRow[] = [];
  const add = (head: Pick<RateChangeRow, 'kind' | 'id' | 'label' | 'status' | 'contactId' | 'currency'>, pieces: readonly Piece[]): void => {
    const mine = new Map<string, RateChangeRow>();
    for (const p of pieces) {
      const move = typeof p.taxCode === 'string' ? moves.get(p.taxCode) : undefined;
      if (move === undefined) continue;
      const reason = reasonOf(day, p.start, p.end);
      if (reason === null) continue;
      const key = `${reason}|${p.taxCode}`;
      const row = mine.get(key);
      // Line by line, as the paper rounds it (`computeLineTax`), never once on the sum.
      const difference = reason === 'spans' ? null : taxOf(p.netMinor, move.newRateBp) - taxOf(p.netMinor, move.oldRateBp);
      if (row === undefined) {
        mine.set(key, {
          ...head,
          contactName: nameOf(head.contactId),
          reason,
          from: p.start,
          to: p.end,
          taxCode: p.taxCode as string,
          ...move,
          netMinor: p.netMinor,
          taxDifferenceMinor: difference,
        });
        continue;
      }
      row.netMinor += p.netMinor;
      if (row.taxDifferenceMinor !== null && difference !== null) row.taxDifferenceMinor += difference;
      if (p.start !== null && (row.from === null || p.start < row.from)) row.from = p.start;
      if (p.end !== null && (row.to === null || p.end > row.to)) row.to = p.end;
    }
    // Nothing left of it (credited, invoiced, delivered): not listed.
    for (const row of mine.values()) if (row.netMinor !== 0) rows.push(row);
  };

  if (moves.size > 0) {
    documents(ctx, day, today, add);
    orders(ctx, day, add);
    const base = baseCurrencyOf(ctx);
    for (const s of seriesReaching(ctx, day)) {
      const end = dayBefore(s.periodEndExclusive);
      add(
        { kind: 'series', id: s.scheduleId, label: s.name, status: s.status, contactId: s.contactId, currency: s.currency ?? base },
        s.lines.map((l) => ({ taxCode: l.taxCode, netMinor: netOfSaid(l), start: s.period, end })),
      );
    }
    for (const m of mandatesReaching(ctx, day)) {
      add(
        { kind: 'mandate', id: m.retainer.id, label: m.retainer.name ?? null, status: m.retainer.status, contactId: m.retainer.contact_id, currency: m.retainer.currency },
        [{ taxCode: m.retainer.tax_code, netMinor: m.feeMinor, start: m.periodStart, end: m.periodLastDay }],
      );
    }
  }

  return ok({
    change: { effectiveFrom: day, inForceTable: before.effectiveFrom !== table.effectiveFrom, oldRates: inBp(oldRates), newRates: inBp(newRates) },
    currentRates: current,
    rows: rows.slice(0, limit),
    total: rows.length,
    counts: countsOf(rows),
  });
}

function inBp(r: Rates): { normalBp: number; reducedBp: number; accommodationBp: number } {
  return { normalBp: r.normal, reducedBp: r.reduced, accommodationBp: r.accommodation };
}

function countsOf(rows: readonly RateChangeRow[]): Record<RateChangeKind, number> {
  const out = { quote: 0, invoice: 0, order: 0, sales_order: 0, series: 0, mandate: 0 };
  for (const kind of RATE_CHANGE_KINDS) out[kind] = new Set(rows.filter((r) => r.kind === kind).map((r) => r.id)).size;
  return out;
}

type Add = (head: Pick<RateChangeRow, 'kind' | 'id' | 'label' | 'status' | 'contactId' | 'currency'>, pieces: readonly Piece[]) => void;

interface DocLine {
  id: string;
  type: string;
  number: string | null;
  status: string;
  contact_id: string | null;
  currency: string;
  tax_code: string | null;
  net: number;
  /** The amounts issued Gutschriften took back from the line, a JSON array. */
  credited: string;
  position: number;
  optional: number;
  accepted_selection: string | null;
  start: string | null;
  end: string | null;
}

/**
 * Offers and A10 orders that can still become an invoice, and invoices whose own dates reach the day (an issued one too: what
 * it bills after the day is performed at the new rate). An optional position counts once the customer has picked it; an offer
 * whose binding date has passed is left out, and so is what a Gutschrift took back from an invoice line.
 */
function documents(ctx: WorkspaceContext, day: string, today: string, add: Add): void {
  const lines = ctx.store.db
    .prepare(
      `SELECT d.id, d.type, d.number, d.status, d.contact_id, d.currency, dl.tax_code,
              dl.line_total_minor AS net, dl.position, dl.optional, d.accepted_selection, (
                SELECT json_group_array(CASE WHEN cl.skonto_minor IS NULL THEN cl.line_total_minor ELSE ${givenBackSql('cl')} END) FROM document c
                  JOIN document_line cl ON cl.workspace_id = c.workspace_id AND cl.document_id = c.id
                 WHERE c.workspace_id = d.workspace_id AND c.credited_document_id = d.id AND c.type = 'credit_note'
                   AND c.status NOT IN ('draft', 'cancelled') AND cl.credited_line_position = dl.position) AS credited,
              COALESCE(dl.supply_date, d.supply_date) AS start, dl.supply_period_end AS "end"
         FROM document d
         JOIN document_line dl ON dl.workspace_id = d.workspace_id AND dl.document_id = d.id
        WHERE d.workspace_id = ?
          AND ((d.type = 'quote' AND d.status IN ('draft', 'issued', 'sent', 'accepted')
                AND (d.status IN ('draft', 'accepted') OR d.valid_until IS NULL OR d.valid_until >= ?))
            OR (d.type = 'order' AND d.status IN ('draft', 'issued', 'sent', 'accepted', 'confirmed'))
            OR (d.type = 'invoice' AND d.status <> 'cancelled'
                AND (COALESCE(dl.supply_date, d.supply_date) >= ? OR dl.supply_period_end >= ?)))
        ORDER BY CASE d.type WHEN 'quote' THEN 0 WHEN 'invoice' THEN 1 ELSE 2 END, d.number IS NULL, d.number, d.created_at, d.id, dl.position`,
    )
    .all(ctx.workspaceId, today, day, day) as DocLine[];
  eachRecord(lines, (l) => l.id, (own) => {
    const d = own[0]!;
    const picked = new Set(acceptedSelectionOf(d.accepted_selection).pickedOptions);
    const counted = own.filter((l) => l.optional !== 1 || picked.has(l.position));
    add(
      { kind: d.type as 'quote' | 'invoice' | 'order', id: d.id, label: d.number, status: d.status, contactId: d.contact_id, currency: d.currency },
      counted.flatMap((l) => [l.net, ...(JSON.parse(l.credited) as number[]).map((c) => -c)].map((netMinor) => ({ taxCode: l.tax_code, netMinor, start: l.start, end: l.end }))),
    );
  });
}

interface OrderLine extends DiscountColumns {
  id: string;
  line_id: string;
  number: string;
  status: string;
  contact_id: string | null;
  currency: string;
  tax_code: string | null;
  qty: number;
  invoiced_qty: number;
  shipped: number;
  unit_price_rappen: number;
  start: string | null;
  end: string | null;
}

/**
 * D03 orders: what is neither invoiced nor shipped yet. A quantity on an issued Lieferschein was performed on its ship day, so
 * one shipped before the day keeps the old rate. A service line's `delivered_qty` is set at confirm and proves nothing.
 */
function orders(ctx: WorkspaceContext, day: string, add: Add): void {
  const lines = ctx.store.db
    .prepare(
      `SELECT o.id, o.number, o.status, o.contact_id, o.currency, l.id AS line_id, l.tax_code, l.qty, l.invoiced_qty, l.unit_price_rappen,
              l.discount_kind, l.discount_value, l.discount_qty,
              COALESCE((SELECT SUM(nl.qty) FROM dn_line nl
                          JOIN delivery_note n ON n.workspace_id = nl.workspace_id AND n.id = nl.delivery_note_id
                         WHERE nl.workspace_id = l.workspace_id AND nl.so_line_id = l.id AND n.status = 'issued'
                           AND COALESCE(n.shipped_on, substr(n.issued_at, 1, 10)) < ?), 0) AS shipped,
              COALESCE(l.supply_date, o.supply_date) AS start, l.supply_period_end AS "end"
         FROM sales_order o
         JOIN so_line l ON l.workspace_id = o.workspace_id AND l.sales_order_id = o.id
        WHERE o.workspace_id = ? AND o.status IN ('draft', 'confirmed', 'partially_delivered', 'delivered')
        ORDER BY o.number, l.sort, l.id`,
    )
    .all(day, ctx.workspaceId) as OrderLine[];
  eachRecord(lines, (l) => l.id, (own) => {
    const o = own[0]!;
    add(
      { kind: 'sales_order', id: o.id, label: o.number, status: o.status, contactId: o.contact_id, currency: o.currency },
      own.map((l) => {
        return { taxCode: l.tax_code, netMinor: openNet(ctx, l), start: l.start, end: l.end };
      }),
    );
  });
}

/** What an order line still brings in: its open quantity at its price. With a discount (D04.3a), what that part adds to the parts before it. */
function openNet(ctx: WorkspaceContext, l: OrderLine): number {
  const open = Math.max(0, l.qty - Math.max(l.invoiced_qty, l.shipped));
  const discount = discountOf(l);
  if (discount === null || open === 0) return lineGross(open, l.unit_price_rappen);
  const line = { unitPriceMinor: l.unit_price_rappen, discount };
  const billed = billedSoFar(ctx, l.line_id);
  const shippedOnly = l.shipped - l.invoiced_qty;
  if (shippedOnly <= 0) return partAsAgreed(line, billed, whole(open));
  const shipped = { qty: whole(l.shipped), netMinor: billed.netMinor + partAsAgreed(line, billed, whole(shippedOnly)) };
  return partAsAgreed(line, shipped, whole(open));
}

/** Hand each run of rows with one id over together (the queries order by record). */
function eachRecord<T>(rows: readonly T[], idOf: (row: T) => string, take: (own: T[]) => void): void {
  let own: T[] = [];
  for (const row of rows) {
    if (own.length > 0 && idOf(own[0]!) !== idOf(row)) {
      take(own);
      own = [];
    }
    own.push(row);
  }
  if (own.length > 0) take(own);
}
