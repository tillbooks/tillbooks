/**
 * D239 (area 09), THE ONE COST AND REVENUE READER of a project. B03's P&L card, list and drilldown and B00's budget
 * bar (`project_budget_actual`, `costing_budget_vs_actual`) all read their figures through `computeComponents`, so
 * the budget bar and the Projekterfolg count the same hours at the same rate by construction (pj-bud-one-number).
 * Before, B00 summed B01's own cost source (every status, no currency check) while B03 read approved-and-later with
 * its own query: two readers, two numbers.
 *
 * READS ONLY. Every statement is a SELECT and every query carries `workspace_id = ?` (§H-TENANT). Nothing here
 * posts, caches or writes; money is integer Rappen, each row rounded once.
 *
 * THE DECISIONS THIS READER CARRIES (gap map §4, §5.1):
 *  - **Time** is the plain worked `minutes` (the ArG record), valued at the entry's snapshot rate (`bill`) or its
 *    cost-rate snapshot (`cost`, falling back per entry to the bill rate, which `costRateMissing` reports). Not
 *    `billedMinutesOf`: a budget and a cost are the effort spent, and the billable split and the rounding are how
 *    much of it a customer pays (e15: "alle Stunden zum Verrechnungssatz", the same rule on both surfaces).
 *  - **Swiss day** (pj-bud-asof, pj-te-timezone): `asOf` and `from` cut a time entry by its work day in `time.zone`
 *    through `../time/day.ts`, never by the UTC day of `started_at`.
 *  - **Foreign currency** (pj-rep-fx): a time entry priced in EUR converts at the rate of its own work day
 *    (`resolveFxRate`, the one rate surface); an invoice or credit-note line converts at the rate its POSTED entry
 *    used (`journal_line.fx_rate`); bills, PO lines and expense lines carry their stored base figures. Only a row no
 *    rate can be found for is reported loud as `missing` (the caller answers `fx_base_missing`), never mixed.
 *  - **Revenue** (pj-rep-revenue-fixed): the posted lines of the project's time (B02's `time_entry.invoice_line_id`),
 *    of its fixed-fee and milestone fees (B02's `project_fee_billing`) and of the Mandate tied to it (B04's
 *    `retainer.project_id`: every line of an invoice a live draw names, the fee line included, whose draw carries
 *    no line of its own; critic 2511 finding 2), each line once, net of posted credit notes on those exact positions.
 *  - **Expense claims** (pj-exp-cost): E02 `expense_line` rows tagged with the project on a POSTED, not reversed
 *    claim, at their base NET (`tax_base_minor`, the figure the posting booked to the expense account).
 */

import type { WorkspaceContext } from '../context.js';
import { resolveFxRate, baseCurrencyOf } from '../fx/rates.js';
import { convertMinor, parseRate } from '../fx/rateMath.js';
import { entryValueMinor } from '../time/time.js';
import { dayStartUtc, throughDayUtc, workDayOf } from '../time/day.js';
import { paidHoldsTax } from '../vat/applyVat.js';
import type { CostingBasis } from './enums.js';

/** The time statuses a slice reads: approved and later (B03's default), or every status (`open`). */
export const APPROVED_STATUSES: readonly string[] = ['approved', 'locked', 'billed'];
export const ALL_TIME_STATUSES: readonly string[] = ['open', 'submitted', 'approved', 'locked', 'billed'];

export interface SliceOptions {
  /** Inclusive Swiss day the slice ends on. */
  asOf?: string | undefined;
  /** Inclusive Swiss day the slice starts on (the monthly budget window, pj-bud-monthly). */
  from?: string | undefined;
  /** The time statuses counted. */
  statuses: readonly string[];
  /** Whether bills, purchases and expense claims are read at all (pj-bud-expenses). Default true. */
  includeCosts?: boolean | undefined;
}

export interface TimeRow {
  id: string;
  phase_id: string | null;
  user_id: string;
  item_id: string | null;
  started_at: string;
  minutes: number;
  billable: number;
  billable_minutes: number | null;
  rate_minor: number;
  rate_currency: string;
  cost_rate_minor: number | null;
  status: string;
  notes: string | null;
  invoice_line_id: string | null;
}

export interface InvoiceLineRow {
  line_id: string;
  position: number;
  description: string | null;
  line_total_minor: number;
  document_id: string;
  number: string | null;
  issue_date: string | null;
  created_at: string;
  currency: string;
  posted_entry_id: string;
  origin: 'time' | 'fee' | 'retainer';
  /** The line in base Rappen at the posted entry's rate. */
  baseMinor: number;
}

export interface CreditLineRow {
  line_id: string;
  line_total_minor: number;
  credited_line_position: number;
  document_id: string;
  number: string | null;
  issue_date: string | null;
  created_at: string;
  currency: string;
  posted_entry_id: string;
  credited_document_id: string;
  baseMinor: number;
}

/** A posted, project-tagged A17 bill: an `expenses` row unmatched, a `purchases` row matched. */
export interface BillCostRow {
  id: string;
  bill_date: string;
  vendor_reference: string | null;
  contact_id: string;
  base_net_minor: number | null;
  entry_id: string | null;
  matched: number;
}

/** A project-tagged D02 PO line with its accrual and open-order quantities resolved. */
export interface PoCostRow {
  id: string;
  po_id: string;
  po_number: string;
  po_status: string;
  po_created_at: string;
  item_id: string | null;
  description: string | null;
  qty: number;
  unit_price_base_rappen: number;
  /** D236 (ek-ch-unit-precision): the line's stored quantity and CHF total, so a quantity is valued pro rata. */
  qty_milli: number | null;
  line_total_base_rappen: number | null;
  received_qty: number;
  billed_qty: number;
}

/** The CHF base of `qty` units of a project PO line, pro rata of its line total, rounded once (never qty x the rounded unit). */
export function poCostValue(row: PoCostRow, qty: number): number {
  const qtyMilli = row.qty_milli ?? row.qty * 1000;
  const total = row.line_total_base_rappen ?? row.qty * row.unit_price_base_rappen;
  if (qtyMilli <= 0) return 0;
  return Math.round((total * qty * 1000) / qtyMilli);
}

/** A project-tagged E02 expense line on a posted, not reversed claim (pj-exp-cost). */
export interface ClaimLineRow {
  id: string;
  claim_id: string;
  expense_date: string;
  category: string;
  description: string | null;
  amount_base_minor: number;
  tax_base_minor: number | null;
  tax_code: string | null;
  posted_entry_id: string;
  /** The line's base net: what the posting booked to the expense account. */
  netBaseMinor: number;
}

/** One time row with its base value under the asked basis. */
export interface ValuedTime extends TimeRow {
  /** Base Rappen at the basis rate; null when no rate converts the entry's currency on its day. */
  baseValueMinor: number | null;
  /** Base Rappen at the BILL rate (for the unbilled and report columns). */
  baseBillValueMinor: number | null;
  workDay: string;
}

export type Components = {
  baseCurrency: string;
  time: ValuedTime[];
  timeMinor: number;
  timeMinutes: number;
  costRateMissing: boolean;
  invoiceLines: InvoiceLineRow[];
  creditLines: CreditLineRow[];
  revenueMinor: number;
  bills: BillCostRow[];
  expensesMinor: number;
  purchasesMinor: number;
  poLines: PoCostRow[];
  accruedPurchasesMinor: number;
  committedMinor: number;
  claimLines: ClaimLineRow[];
  claimsMinor: number;
  /** Rows no rate could convert to base: the caller answers `fx_base_missing` with these ids. */
  missing: string[];
};

/** Received-not-yet-billed quantity: the accrual leg, clamped so a match can never drive it negative. */
export function unbilledQty(row: PoCostRow): number {
  return Math.max(0, row.received_qty - row.billed_qty);
}

/** Ordered-not-yet-received quantity on an OPEN (`sent`/`received`) PO: the committed leg. */
export function openQty(row: PoCostRow): number {
  if (row.po_status !== 'sent' && row.po_status !== 'received') return 0;
  return Math.max(0, row.qty - row.received_qty);
}

/** A per-call cache of `resolveFxRate`, keyed by currency and day, so a long sheet resolves each pair once. */
export class RateCache {
  private readonly map = new Map<string, bigint | null>();
  constructor(private readonly ctx: WorkspaceContext) {}
  rate(currency: string, day: string): bigint | null {
    const key = `${currency}|${day}`;
    if (this.map.has(key)) return this.map.get(key) as bigint | null;
    const resolved = resolveFxRate(this.ctx, { currency, date: day });
    const value = resolved.ok ? resolved.resolved.rateScaled : null;
    this.map.set(key, value);
    return value;
  }
}

/** One entry's value in its own currency under a basis (P2, round-once, B01's `entryValueMinor`). */
export function timeValueInCurrency(row: TimeRow, basis: CostingBasis): number {
  const rate = basis === 'cost' && row.cost_rate_minor !== null ? row.cost_rate_minor : row.rate_minor;
  return entryValueMinor(row.minutes, rate);
}

/** A value in `currency` on `day` as base Rappen, or null when no rate converts it. */
export function toBase(base: string, rates: RateCache, minor: number, currency: string, day: string): number | null {
  if (currency === base) return minor;
  const rate = rates.rate(currency, day);
  return rate === null ? null : convertMinor(minor, rate);
}

export interface TimeFilter {
  projectId?: string | undefined;
  asOf?: string | undefined;
  from?: string | undefined;
  statuses: readonly string[];
  userId?: string | undefined;
  contactId?: string | undefined;
}

/** The time rows of a slice (no FX yet). Day cuts are Swiss days (`time.zone`). */
export function readTimeRows(ctx: WorkspaceContext, filter: TimeFilter): (TimeRow & { project_id: string })[] {
  const params: unknown[] = [ctx.workspaceId, ...filter.statuses];
  let where = `te.workspace_id = ? AND te.minutes IS NOT NULL AND te.status IN (${filter.statuses.map(() => '?').join(', ')})`;
  if (filter.projectId !== undefined) {
    where += ' AND te.project_id = ?';
    params.push(filter.projectId);
  }
  if (filter.userId !== undefined) {
    where += ' AND te.user_id = ?';
    params.push(filter.userId);
  }
  if (filter.contactId !== undefined) {
    where += ' AND p.contact_id = ?';
    params.push(filter.contactId);
  }
  if (filter.from !== undefined) {
    where += ' AND te.started_at >= ?';
    params.push(dayStartUtc(ctx, filter.from));
  }
  if (filter.asOf !== undefined) {
    where += ' AND te.started_at < ?';
    params.push(throughDayUtc(ctx, filter.asOf));
  }
  return ctx.store.db
    .prepare(
      `SELECT te.id, te.project_id, te.phase_id, te.user_id, te.item_id, te.started_at, te.minutes, te.billable,
              te.billable_minutes, te.rate_minor, te.rate_currency, te.cost_rate_minor, te.status, te.notes,
              te.invoice_line_id
         FROM time_entry te
         JOIN project p ON p.id = te.project_id AND p.workspace_id = te.workspace_id
        WHERE ${where}
        ORDER BY te.started_at, te.id`,
    )
    .all(...params) as (TimeRow & { project_id: string })[];
}

/** Value time rows in base under a basis, each at its own work day's rate. */
export function valueTime<T extends TimeRow>(
  ctx: WorkspaceContext,
  rows: readonly T[],
  basis: CostingBasis,
  base: string,
  rates: RateCache,
): (T & ValuedTime)[] {
  return rows.map((row) => {
    const workDay = workDayOf(ctx, row.started_at);
    return {
      ...row,
      workDay,
      baseValueMinor: toBase(base, rates, timeValueInCurrency(row, basis), row.rate_currency, workDay),
      baseBillValueMinor: toBase(base, rates, entryValueMinor(row.minutes, row.rate_minor), row.rate_currency, workDay),
    };
  });
}

/** The posted entry's FX rate (every foreign line of one entry shares the posting's rate). */
function postedRate(ctx: WorkspaceContext, entryId: string): bigint | null {
  const row = ctx.store.db
    .prepare(
      `SELECT jl.fx_rate AS fx_rate FROM journal_line jl
         JOIN journal_entry je ON je.id = jl.entry_id
        WHERE je.workspace_id = ? AND jl.entry_id = ? AND jl.fx_rate IS NOT NULL
        LIMIT 1`,
    )
    .get(ctx.workspaceId, entryId) as { fx_rate: string } | undefined;
  return row === undefined ? null : parseRate(row.fx_rate);
}

/** The project's revenue line ids, each once, with where it came from (time, fee or Mandat). */
const PROJECT_LINES = `(
  SELECT line_id, MIN(origin) AS origin FROM (
    SELECT invoice_line_id AS line_id, 'time' AS origin FROM time_entry
     WHERE workspace_id = ? AND project_id = ? AND invoice_line_id IS NOT NULL
    UNION
    SELECT invoice_line_id, 'fee' FROM project_fee_billing
     WHERE workspace_id = ? AND project_id = ?
    UNION
    SELECT ml.id, 'retainer' FROM retainer_draws_live dr
      JOIN retainer r ON r.id = dr.retainer_id AND r.workspace_id = dr.workspace_id
      JOIN document_line ml ON ml.document_id = dr.invoice_id AND ml.workspace_id = dr.workspace_id
     WHERE dr.workspace_id = ? AND r.project_id = ? AND dr.invoice_id IS NOT NULL
  ) GROUP BY line_id
)`;

function lineParams(ctx: WorkspaceContext, projectId: string): unknown[] {
  return [ctx.workspaceId, projectId, ctx.workspaceId, projectId, ctx.workspaceId, projectId];
}

function invoiceLineRows(ctx: WorkspaceContext, projectId: string, asOf: string | undefined, base: string, missing: string[]): InvoiceLineRow[] {
  const params: unknown[] = [...lineParams(ctx, projectId), ctx.workspaceId];
  let dateCut = '';
  if (asOf !== undefined) {
    dateCut = ' AND substr(IFNULL(d.issue_date, d.created_at), 1, 10) <= ?';
    params.push(asOf);
  }
  const rows = ctx.store.db
    .prepare(
      `SELECT dl.id AS line_id, dl.position, dl.description, dl.line_total_minor, l.origin,
              d.id AS document_id, d.number, d.issue_date, d.created_at, d.currency, d.posted_entry_id
         FROM ${PROJECT_LINES} l
         JOIN document_line dl ON dl.id = l.line_id
         JOIN document d ON d.id = dl.document_id AND d.workspace_id = dl.workspace_id
        WHERE dl.workspace_id = ? AND d.type = 'invoice' AND d.posted_entry_id IS NOT NULL${dateCut}
        ORDER BY IFNULL(d.issue_date, d.created_at), dl.id`,
    )
    .all(...params) as Omit<InvoiceLineRow, 'baseMinor'>[];
  const out: InvoiceLineRow[] = [];
  for (const row of rows) {
    const baseMinor = lineBase(ctx, row.line_total_minor, row.currency, row.posted_entry_id, base);
    if (baseMinor === null) {
      missing.push(row.line_id);
      continue;
    }
    out.push({ ...row, baseMinor });
  }
  return out;
}

function lineBase(ctx: WorkspaceContext, minor: number, currency: string, entryId: string, base: string): number | null {
  if (currency === base) return minor;
  const rate = postedRate(ctx, entryId);
  return rate === null ? null : convertMinor(minor, rate);
}

function creditLineRows(ctx: WorkspaceContext, projectId: string, asOf: string | undefined, base: string, missing: string[]): CreditLineRow[] {
  const params: unknown[] = [ctx.workspaceId, ...lineParams(ctx, projectId)];
  let dateCut = '';
  if (asOf !== undefined) {
    dateCut = ' AND substr(IFNULL(cn.issue_date, cn.created_at), 1, 10) <= ?';
    params.push(asOf);
  }
  const rows = ctx.store.db
    .prepare(
      `SELECT cl.id AS line_id, cl.line_total_minor, cl.credited_line_position,
              cn.id AS document_id, cn.number, cn.issue_date, cn.created_at, cn.currency,
              cn.posted_entry_id, cn.credited_document_id
         FROM document_line cl
         JOIN document cn ON cn.id = cl.document_id AND cn.workspace_id = cl.workspace_id
        WHERE cl.workspace_id = ?
          AND cn.type = 'credit_note' AND cn.posted_entry_id IS NOT NULL
          AND cn.credited_document_id IS NOT NULL
          AND cl.credited_line_position IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM document_line il JOIN ${PROJECT_LINES} l ON l.line_id = il.id
             WHERE il.workspace_id = cl.workspace_id
               AND il.document_id = cn.credited_document_id
               AND il.position = cl.credited_line_position
          )${dateCut}
        ORDER BY IFNULL(cn.issue_date, cn.created_at), cl.id`,
    )
    .all(...params) as Omit<CreditLineRow, 'baseMinor'>[];
  const out: CreditLineRow[] = [];
  for (const row of rows) {
    const baseMinor = lineBase(ctx, row.line_total_minor, row.currency, row.posted_entry_id, base);
    if (baseMinor === null) {
      missing.push(row.line_id);
      continue;
    }
    out.push({ ...row, baseMinor });
  }
  return out;
}

function billCostRows(ctx: WorkspaceContext, projectId: string, asOf: string | undefined): BillCostRow[] {
  const params: unknown[] = [ctx.workspaceId, projectId];
  let dateCut = '';
  if (asOf !== undefined) {
    dateCut = ' AND b.bill_date <= ?';
    params.push(asOf);
  }
  return ctx.store.db
    .prepare(
      `SELECT b.id, b.bill_date, b.vendor_reference, b.contact_id, b.base_net_minor, b.entry_id,
              EXISTS (
                SELECT 1 FROM po_match m
                 WHERE m.workspace_id = b.workspace_id AND m.bill_id = b.id
                   AND m.status IN ('matched', 'overridden')
              ) OR EXISTS (
                -- D236 ek-use-two-matches: the one match table since then (both verbs write it); a reversed
                -- match is no match. A legacy po_match row above still counts, so nothing is lost.
                SELECT 1 FROM three_way_match t
                 WHERE t.workspace_id = b.workspace_id AND t.bill_id = b.id
                   AND t.status IN ('matched', 'partial', 'overridden')
              ) AS matched
         FROM vendor_bill b
        WHERE b.workspace_id = ? AND b.project_id = ? AND b.status = 'posted'${dateCut}
        ORDER BY b.bill_date, b.id`,
    )
    .all(...params) as BillCostRow[];
}

/**
 * The project's tagged `po_line` rows on non-cancelled POs, with `received_qty` re-derived from the DATED receipt
 * lines when `asOf` cuts. `billed_qty` stays the current counter under `asOf`: D02 stores no dated billed quantity,
 * and the accrual clamps at 0 rather than fabricating a history the source does not hold.
 */
function poCostRows(ctx: WorkspaceContext, projectId: string, asOf: string | undefined): PoCostRow[] {
  const params: unknown[] = [];
  let receivedExpr = 'l.received_qty';
  if (asOf !== undefined) {
    receivedExpr = `(SELECT COALESCE(SUM(grl.qty), 0) FROM goods_receipt_line grl
                       JOIN goods_receipt gr ON gr.id = grl.receipt_id AND gr.workspace_id = grl.workspace_id
                      WHERE grl.workspace_id = l.workspace_id AND grl.po_line_id = l.id
                        AND substr(gr.received_at, 1, 10) <= ?)`;
    params.push(asOf);
  }
  params.push(ctx.workspaceId, projectId);
  let poCut = '';
  if (asOf !== undefined) {
    // `created_at` is an instant: created by the end of the book day `asOf` (engine-book-day).
    poCut = ' AND po.created_at < ?';
    params.push(throughDayUtc(ctx, asOf));
  }
  return ctx.store.db
    .prepare(
      `SELECT l.id, l.po_id, po.number AS po_number, po.status AS po_status, po.created_at AS po_created_at,
              l.item_id, l.description, l.qty, l.unit_price_base_rappen, l.qty_milli, l.line_total_base_rappen,
              ${receivedExpr} AS received_qty, l.billed_qty
         FROM po_line l
         JOIN purchase_order po ON po.id = l.po_id AND po.workspace_id = l.workspace_id
        WHERE l.workspace_id = ? AND l.project_id = ? AND po.status <> 'cancelled'${poCut}
        ORDER BY po.created_at, l.id`,
    )
    .all(...params) as PoCostRow[];
}

function claimLineRows(ctx: WorkspaceContext, projectId: string, asOf: string | undefined, from: string | undefined): ClaimLineRow[] {
  const params: unknown[] = [ctx.workspaceId, projectId];
  let cut = '';
  if (from !== undefined) {
    cut += ' AND l.expense_date >= ?';
    params.push(from);
  }
  if (asOf !== undefined) {
    cut += ' AND l.expense_date <= ?';
    params.push(asOf);
  }
  const rows = ctx.store.db
    .prepare(
      `SELECT l.id, l.claim_id, l.expense_date, l.category, l.description, l.amount_base_minor, l.tax_base_minor,
              l.tax_code, c.posted_entry_id
         FROM expense_line l
         JOIN expense_claim c ON c.id = l.claim_id AND c.workspace_id = l.workspace_id
        WHERE l.workspace_id = ? AND l.project_id = ?
          AND c.posted_entry_id IS NOT NULL AND c.reversal_entry_id IS NULL${cut}
        ORDER BY l.expense_date, l.id`,
    )
    .all(...params) as Omit<ClaimLineRow, 'netBaseMinor'>[];
  return rows.map((row) => ({ ...row, netBaseMinor: bookedWhole(ctx, row) ? row.amount_base_minor : (row.tax_base_minor ?? row.amount_base_minor) }));
}

/**
 * A Bezugsteuer line captured until 1.0.0-beta.11.2 holds a net with the tax taken out, and it is frozen once submitted. Approved
 * since, its whole amount went to the expense account. The posted entry says which of the two was booked.
 */
function bookedWhole(ctx: WorkspaceContext, row: Omit<ClaimLineRow, 'netBaseMinor'>): boolean {
  if (row.tax_code === null || row.tax_base_minor === null || row.tax_base_minor === row.amount_base_minor || paidHoldsTax(ctx, row.tax_code)) return false;
  return (
    ctx.store.db
      .prepare('SELECT 1 FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND e.id = ? AND l.tax_code = ? AND ABS(l.tax_base_minor) = ? LIMIT 1')
      .get(ctx.workspaceId, row.posted_entry_id, row.tax_code, row.amount_base_minor) !== undefined
  );
}

/**
 * Compute every component of one project ONCE, in base Rappen. The card, the list row, the drilldown, the budget
 * bar and the budget comparison all read this. A monthly window (`from`) cuts time, bills and expense claims by
 * their own day; the PO accrual has no dated billed quantity and is read whole (the stated limit above).
 */
export function computeComponents(ctx: WorkspaceContext, projectId: string, opts: SliceOptions, basis: CostingBasis): Components {
  const base = baseCurrencyOf(ctx);
  const rates = new RateCache(ctx);
  const missing: string[] = [];

  const time = valueTime(ctx, readTimeRows(ctx, { projectId, asOf: opts.asOf, from: opts.from, statuses: opts.statuses }), basis, base, rates);
  let timeMinor = 0;
  let timeMinutes = 0;
  let costRateMissing = false;
  for (const row of time) {
    timeMinutes += row.minutes;
    if (row.cost_rate_minor === null) costRateMissing = true;
    if (row.baseValueMinor === null) missing.push(row.id);
    else timeMinor += row.baseValueMinor;
  }

  const invoiceLines = invoiceLineRows(ctx, projectId, opts.asOf, base, missing);
  const creditLines = creditLineRows(ctx, projectId, opts.asOf, base, missing);
  let revenueMinor = 0;
  for (const row of invoiceLines) revenueMinor += row.baseMinor;
  for (const row of creditLines) revenueMinor -= row.baseMinor;

  const includeCosts = opts.includeCosts !== false;
  let bills = includeCosts ? billCostRows(ctx, projectId, opts.asOf) : [];
  if (opts.from !== undefined) bills = bills.filter((b) => b.bill_date >= (opts.from as string));
  const poLines = includeCosts ? poCostRows(ctx, projectId, opts.asOf) : [];
  const claimLines = includeCosts ? claimLineRows(ctx, projectId, opts.asOf, opts.from) : [];

  let expensesMinor = 0;
  let purchasesMinor = 0;
  for (const row of bills) {
    // A posted bill always stores its base figures (A17 fills them on post); a NULL is a file this engine did not
    // write, and the honest answer is the loud one, not a zero-valued expense.
    if (row.base_net_minor === null) {
      missing.push(row.id);
      continue;
    }
    if (row.matched === 1) purchasesMinor += row.base_net_minor;
    else expensesMinor += row.base_net_minor;
  }
  let accruedPurchasesMinor = 0;
  let committedMinor = 0;
  for (const row of poLines) {
    accruedPurchasesMinor += poCostValue(row, unbilledQty(row));
    committedMinor += poCostValue(row, openQty(row));
  }
  let claimsMinor = 0;
  for (const row of claimLines) claimsMinor += row.netBaseMinor;

  return {
    baseCurrency: base,
    time,
    timeMinor,
    timeMinutes,
    costRateMissing,
    invoiceLines,
    creditLines,
    revenueMinor,
    bills,
    expensesMinor,
    purchasesMinor,
    poLines,
    accruedPurchasesMinor,
    committedMinor,
    claimLines,
    claimsMinor,
    missing,
  };
}

/** The cost total of a computation: time + bills + accrual + expense claims (committed stays beside it). */
export function costOf(c: Components): number {
  return c.timeMinor + c.expensesMinor + c.purchasesMinor + c.accruedPurchasesMinor + c.claimsMinor;
}
