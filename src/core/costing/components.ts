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
 *  - **Goods** (row stock-job, J02 US-J02.9): what the store gave out for the project, at the cost J03 gives those
 *    issues, less the project's own purchases of the same goods (`./goods.ts`: one purchase is one cost). Goods without
 *    a cost count nothing and are named (`goodsMissingCost`).
 *  - **Journal lines** (KR1-C1, US-A01.K28): a posted P&L line whose own `journal_line.project_id` names the project,
 *    on an entry no side table owns (`SIDE_OWNED_POSTINGS`): an income line to revenue, an expense line to cost.
 */

import { shareByKey } from '../accounts/costCentreSpread.js';
import { notPrepaymentInvoice, setOffCosts } from '../purchase/setOffCosts.js';
import type { WorkspaceContext } from '../context.js';
import { entryTextFor } from '../settlement/entryText.js';
import { resolveFxRate, baseCurrencyOf } from '../fx/rates.js';
import { convertMinor, parseRate } from '../fx/rateMath.js';
import { entryValueMinor } from '../time/time.js';
import { bookToday, dayStartUtc, throughDayUtc, workDayOf } from '../time/day.js';
import { previousDay } from '../cash/count/day.js';
import type { CostingBasis } from './enums.js';
import { bringsGoodsSql } from '../purchase/openOrders.js';
import { coveredPurchases, goodsShownFor, projectGoods } from './goods.js';
import type { CountedPurchase, GoodsCoverRow, GoodsRow } from './goods.js';
import { billedOnOrderLines } from './orderBills.js';
import { givenBackSql } from '../sales/creditLine.js';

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
  origin: 'time' | 'fee' | 'goods' | 'retainer';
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
  /** The project's share as the bill was written, before supplier credits and Skonto. */
  billed_net_minor: number | null;
  entry_id: string | null;
  matched: number;
  /** Whether the project carries the whole bill. */
  whole?: boolean;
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
  /** Order units the receipts put into the store: none for a direct delivery or a line without stock. */
  stored_qty: number;
  /** Stock units one order unit is. */
  purchase_factor: number;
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
  posted_entry_id: string;
  /** The line's base net: what the posting booked to the expense account. */
  netBaseMinor: number;
}

/** KR1-C1: a P&L line carrying the project in its own column, on a posting no side table owns. */
export interface JournalLineRow {
  line_id: string;
  entry_id: string;
  date: string;
  ref: string | null;
  description: string | null;
  source: string;
  reverses_entry_id: string | null;
  account_id: string;
  account_number: string;
  account_type: 'income' | 'expense';
  cost_center_id: string | null;
  /** Base Rappen as the component reads it: an income line credit minus debit, an expense line debit minus credit. */
  baseMinor: number;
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
  /** US-J02.9: the goods the project took from the store and kept, up to the slice's last day. */
  goods: GoodsRow[];
  /** What of the project's purchases those goods were: counted with the purchase, taken off here. */
  goodsCovered: GoodsCoverRow[];
  goodsMinor: number;
  /** The goods of each phase, over the slice's window. Gross: no purchase names a phase, so nothing is taken off. */
  goodsByPhase: Map<string, number>;
  /** Whether goods are answered at all: the setting is on, or a movement names the project. */
  goodsShown: boolean;
  /** KR1-C1: the P&L lines whose own `journal_line.project_id` names the project, on postings no side table owns. */
  journalLines: JournalLineRow[];
  /** Their income lines, credit minus debit, in base (inside `revenueMinor`). */
  journalRevenueMinor: number;
  /** Their expense lines, debit minus credit, in base (inside `costOf`). */
  journalCostMinor: number;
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

/** The project's revenue line ids, each once, with where it came from (time, fee, goods or Mandat). */
const PROJECT_LINES = `(
  SELECT line_id, MIN(origin) AS origin FROM (
    SELECT invoice_line_id AS line_id, 'time' AS origin FROM time_entry
     WHERE workspace_id = ? AND project_id = ? AND invoice_line_id IS NOT NULL
    UNION
    SELECT invoice_line_id, 'fee' FROM project_fee_billing
     WHERE workspace_id = ? AND project_id = ?
    UNION
    SELECT invoice_line_id, 'goods' FROM stock_movement_billing
     WHERE workspace_id = ? AND project_id = ? AND released_at IS NULL
    UNION
    SELECT ml.id, 'retainer' FROM retainer_draws_live dr
      JOIN retainer r ON r.id = dr.retainer_id AND r.workspace_id = dr.workspace_id
      JOIN document_line ml ON ml.document_id = dr.invoice_id AND ml.workspace_id = dr.workspace_id
     WHERE dr.workspace_id = ? AND r.project_id = ? AND dr.invoice_id IS NOT NULL
  ) GROUP BY line_id
)`;

function lineParams(ctx: WorkspaceContext, projectId: string): unknown[] {
  return [ctx.workspaceId, projectId, ctx.workspaceId, projectId, ctx.workspaceId, projectId, ctx.workspaceId, projectId];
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
        WHERE dl.workspace_id = ? AND d.type = 'invoice' AND d.posted_entry_id IS NOT NULL AND d.status <> 'cancelled'${dateCut}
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
      `SELECT cl.id AS line_id, CASE WHEN cl.skonto_minor IS NULL THEN cl.line_total_minor ELSE ${givenBackSql('cl')} END AS line_total_minor, cl.credited_line_position,
              cn.id AS document_id, cn.number, cn.issue_date, cn.created_at, cn.currency,
              cn.posted_entry_id, cn.credited_document_id
         FROM document_line cl
         JOIN document cn ON cn.id = cl.document_id AND cn.workspace_id = cl.workspace_id
        WHERE cl.workspace_id = ?
          AND cn.type = 'credit_note' AND cn.posted_entry_id IS NOT NULL AND cn.status <> 'cancelled'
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
  const params: unknown[] = [ctx.workspaceId, projectId, projectId, projectId];
  let dateCut = '';
  if (asOf !== undefined) {
    dateCut = ' AND b.bill_date <= ?';
    params.push(asOf);
  }
  // D285 wo-bill-project (F10): a bill belongs to the project through its head OR through any line or split naming it.
  const rows = ctx.store.db
    .prepare(
      `SELECT b.id, b.bill_date, b.vendor_reference, b.contact_id, b.base_net_minor, b.net_minor, b.project_id, b.entry_id,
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
        WHERE b.workspace_id = ? AND b.status = 'posted' AND ${notPrepaymentInvoice('b')}
          AND (b.project_id = ?
               OR EXISTS (SELECT 1 FROM vendor_bill_line vl WHERE vl.workspace_id = b.workspace_id AND vl.vendor_bill_id = b.id
                           AND (vl.project_id = ?
                                OR (vl.splits_json IS NOT NULL AND EXISTS (SELECT 1 FROM json_each(vl.splits_json) WHERE json_extract(value, '$.projectId') = ?)))))${dateCut}
        ORDER BY b.bill_date, b.id`,
    )
    .all(...params) as (BillCostRow & { net_minor: number; project_id: string | null })[];
  return rows.map(({ net_minor, project_id, ...row }) => ({ ...row, ...projectShareOf(ctx, row, net_minor, project_id, projectId, asOf) }));
}

/**
 * D285 wo-bill-project, wo-vendor-credit, wo-skonto (17.12.2026): what of one posted bill the project carries, in base
 * currency. A head-only bill: its whole net when the head names the project. A bill with lines: each line's net when
 * the line (or, naming none, the head) names the project, and a split line by its own key (a split's project, else the
 * line's, else the head's). Then the corrections reduce it by the same share: every live supplier credit naming the
 * bill (`vendor_credit.net_minor`) and every Skonto on a payment not reversed (`payment_allocation.skonto_minor`),
 * dated up to `asOf` when the read cuts. Null stays null (a file this engine did not write).
 */
function projectShareOf(
  ctx: WorkspaceContext,
  bill: { id: string; base_net_minor: number | null },
  netMinor: number,
  headProject: string | null,
  projectId: string,
  asOf: string | undefined,
): { base_net_minor: number | null; billed_net_minor: number | null; whole: boolean } {
  if (bill.base_net_minor === null) return { base_net_minor: null, billed_net_minor: null, whole: false };
  const lines = ctx.store.db
    .prepare('SELECT net_minor, project_id, amount_minor, splits_json FROM vendor_bill_line WHERE workspace_id = ? AND vendor_bill_id = ? ORDER BY position')
    .all(ctx.workspaceId, bill.id) as { net_minor: number; project_id: string | null; amount_minor: number; splits_json: string | null }[];
  let projectNet: number;
  if (lines.length === 0) {
    projectNet = headProject === projectId ? netMinor : 0;
  } else {
    projectNet = 0;
    for (const l of lines) {
      const lineProject = l.project_id ?? headProject;
      const splits = l.splits_json === null ? [] : (JSON.parse(l.splits_json) as { projectId?: string; percent?: number; amountMinor?: number }[]);
      if (splits.length === 0) {
        if (lineProject === projectId) projectNet += l.net_minor;
        continue;
      }
      const weights = splits.map((sp) => sp.amountMinor ?? sp.percent ?? 0);
      const shares = shareByKey(l.net_minor, weights);
      splits.forEach((sp, i) => {
        if ((sp.projectId ?? lineProject) === projectId) projectNet += shares[i] as number;
      });
    }
  }
  const whole = projectNet === netMinor;
  if (projectNet === 0 || netMinor === 0) return { base_net_minor: 0, billed_net_minor: 0, whole };
  const cut = asOf !== undefined ? ' AND c.credit_date <= ?' : '';
  const credited = ctx.store.db
    .prepare(
      // D341: a credit in another currency books its own francs (`base_net_minor`), which leave the project as they are.
      `SELECT COALESCE(SUM(CASE WHEN c.base_net_minor IS NULL THEN c.net_minor ELSE 0 END), 0) AS n, COALESCE(SUM(c.base_net_minor), 0) AS base
         FROM vendor_credit c WHERE c.workspace_id = ? AND c.corrects_bill_id = ? AND c.status = 'posted'${cut}`,
    )
    .get(ctx.workspaceId, bill.id, ...(asOf !== undefined ? [asOf] : [])) as { n: number; base: number };
  const payCut = asOf !== undefined ? ' AND p.date <= ?' : '';
  const skonto = (ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(a.skonto_minor), 0) AS n FROM payment_allocation a JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? AND a.target_kind = 'vendor_bill' AND a.target_id = ? AND p.reversed_at IS NULL${payCut}`,
    )
    .get(ctx.workspaceId, bill.id, ...(asOf !== undefined ? [asOf] : [])) as { n: number }).n;
  // The bill's own base-to-document ratio converts the project's share (a CHF bill: one to one); the corrections
  // are in the bill's currency and reduce the project by its share of the bill.
  const reduced = projectNet - Math.round(((credited.n + skonto) * projectNet) / netMinor);
  // A47 (N10): what set-offs of Anzahlungen booked on the cost of this bill.
  const setOff = setOffCosts(ctx, { billId: bill.id, ...(asOf !== undefined ? { asOf } : {}) }).reduce((n, r) => n + r.netBaseMinor, 0);
  const inBase = (minor: number): number => Math.round((minor * (bill.base_net_minor as number)) / netMinor);
  return { base_net_minor: inBase(reduced) - Math.round((credited.base * projectNet) / netMinor) + Math.round((setOff * projectNet) / netMinor), billed_net_minor: inBase(projectNet), whole };
}

/**
 * The project's tagged `po_line` rows on non-cancelled POs (a framework agreement is left out: its call-offs carry the cost), with `received_qty` re-derived from the DATED receipt
 * lines when `asOf` cuts. `billed_qty` is the current counter here; `billedOnOrderLines` cuts it by the day of the bills.
 */
function poCostRows(ctx: WorkspaceContext, projectId: string, asOf: string | undefined): PoCostRow[] {
  const params: unknown[] = [];
  let receivedExpr = 'l.received_qty';
  let storedCut = '';
  if (asOf !== undefined) {
    receivedExpr = `(SELECT COALESCE(SUM(grl.qty), 0) FROM goods_receipt_line grl
                       JOIN goods_receipt gr ON gr.id = grl.receipt_id AND gr.workspace_id = grl.workspace_id
                      WHERE grl.workspace_id = l.workspace_id AND grl.po_line_id = l.id
                        AND substr(gr.received_at, 1, 10) <= ?)`;
    storedCut = ' AND substr(gr.received_at, 1, 10) <= ?';
    params.push(asOf, asOf);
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
              ${receivedExpr} AS received_qty, l.billed_qty, COALESCE(l.purchase_factor, 1) AS purchase_factor,
              (SELECT COALESCE(SUM(grl.qty), 0) FROM goods_receipt_line grl
                 JOIN goods_receipt gr ON gr.id = grl.receipt_id AND gr.workspace_id = grl.workspace_id
                WHERE grl.workspace_id = l.workspace_id AND grl.po_line_id = l.id AND grl.stock_movement_id IS NOT NULL${storedCut}) AS stored_qty
         FROM po_line l
         JOIN purchase_order po ON po.id = l.po_id AND po.workspace_id = l.workspace_id
        WHERE l.workspace_id = ? AND l.project_id = ? AND po.status <> 'cancelled' AND ${bringsGoodsSql('po')}${poCut}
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
              c.posted_entry_id
         FROM expense_line l
         JOIN expense_claim c ON c.id = l.claim_id AND c.workspace_id = l.workspace_id
        WHERE l.workspace_id = ? AND l.project_id = ?
          AND c.posted_entry_id IS NOT NULL AND c.reversal_entry_id IS NULL${cut}
        ORDER BY l.expense_date, l.id`,
    )
    .all(...params) as Omit<ClaimLineRow, 'netBaseMinor'>[];
  return rows.map((row) => ({ ...row, netBaseMinor: row.tax_base_minor ?? row.amount_base_minor }));
}

// ------------------------------------------------------------------------------------------------
// KR1-C1 (US-A01.K28): the project on the journal line
// ------------------------------------------------------------------------------------------------

/**
 * THE SIDE-OWNED POSTINGS: the source tables the readers above take a figure from that also POST, each with the
 * reader that reads it. A posting such a table made (whatever its project, status or date) is counted by that reader
 * from the side row, so the journal component below never counts its lines, whatever their column says: a bill whose
 * post one day writes the column, or the storno of a linked bill, whose mirror carries the project in its column
 * (`reverseOwnedEntry`), would otherwise count twice, or count a storno against a bill the reader no longer counts.
 *
 * The entry columns are NOT listed here: they are read from the schema (every column of the table with a foreign key
 * to `journal_entry`), so a storno column a table grows is excluded with it. `where` narrows a table to the rows the
 * reader reads (`t` is the table): a payment is the bill reader's only where it settles a vendor bill (Skonto,
 * `projectShareOf`). `test/costing/kr1-journal-component.test.mjs` holds this list against the SQL of this file:
 * every table a reader here reads that posts must be on it.
 */
export const SIDE_OWNED_POSTINGS: readonly { table: string; reader: string; where?: string }[] = [
  { table: 'vendor_bill', reader: 'billCostRows (expenses, purchases)' },
  { table: 'vendor_credit', reader: 'projectShareOf (a supplier credit reduces the bill)' },
  { table: 'supplier_prepayment_application', reader: 'projectShareOf (what a set-off booked on the cost of the bill)' },
  { table: 'supplier_prepayment', reader: 'projectShareOf (only the account it stands on; paying in advance is no cost)' },
  {
    table: 'payment',
    reader: 'projectShareOf (Skonto reduces the bill)',
    where: "EXISTS (SELECT 1 FROM payment_allocation pa WHERE pa.workspace_id = t.workspace_id AND pa.payment_id = t.id AND pa.target_kind = 'vendor_bill')",
  },
  { table: 'payment_allocation', reader: 'projectShareOf (Skonto reduces the bill)', where: "t.target_kind = 'vendor_bill'" },
  { table: 'expense_claim', reader: 'claimLineRows (expense_claims)' },
  { table: 'document', reader: 'invoiceLineRows, creditLineRows (revenue)' },
];

/**
 * The `journal_entry` columns of a table (its posting and its storno), read from the schema's foreign keys. Every
 * table on `SIDE_OWNED_POSTINGS` is created at store open; a table that was absent would answer no foreign key, so
 * no existence probe is needed (and none walks the schema catalogue, D296 lint (a)).
 */
function entryColumnsOf(ctx: WorkspaceContext, table: string): string[] {
  return (ctx.store.db.pragma(`foreign_key_list(${table})`) as { table: string; from: string }[])
    .filter((fk) => fk.table === 'journal_entry')
    .map((fk) => fk.from);
}

/**
 * The SQL (a subquery answering `entry_id`) of every side-owned posting of this workspace and, recursively, every
 * entry that reverses one (a storno of a storno included), with its parameters. §H-TENANT: each arm filters `workspace_id`.
 */
function sideOwnedEntriesSql(ctx: WorkspaceContext): { sql: string; params: unknown[] } {
  const arms: string[] = [];
  const params: unknown[] = [];
  for (const owner of SIDE_OWNED_POSTINGS) {
    for (const column of entryColumnsOf(ctx, owner.table)) {
      arms.push(
        `SELECT t.${column} AS entry_id FROM ${owner.table} t WHERE t.workspace_id = ? AND t.${column} IS NOT NULL${owner.where !== undefined ? ` AND ${owner.where}` : ''}`,
      );
      params.push(ctx.workspaceId);
    }
  }
  if (arms.length === 0) arms.push('SELECT NULL AS entry_id WHERE 0');
  params.push(ctx.workspaceId);
  return {
    sql: `WITH RECURSIVE side_owned(entry_id) AS (
            ${arms.join('\n            UNION\n            ')}
            UNION
            SELECT r.id FROM journal_entry r JOIN side_owned s ON r.reverses_entry_id = s.entry_id WHERE r.workspace_id = ?
          )
          SELECT entry_id FROM side_owned WHERE entry_id IS NOT NULL`,
    params,
  };
}

/**
 * THE JOURNAL COMPONENT (KR1-C1): the posted P&L lines whose OWN column `journal_line.project_id` names the project,
 * on entries no side table owns (`SIDE_OWNED_POSTINGS`, with their stornos). Never the link rows: a link restates a
 * side-table fact, and the side readers count those sources themselves (the wage journal, which no reader here
 * counts, stays uncounted as it was). An income line adds credit minus debit to revenue, an expense line debit minus
 * credit to cost, both in base (`base_*_minor`, the posting's own conversion).
 *
 * A line of a storno counts only where it mirrors a COUNTED line of the entry it reverses (same account and cost
 * centre, sides swapped, the same project in the column). A storno's mirror carries the project the reader answered
 * for its target, which may come from a link: such a target line is not counted here, so its storno is not either,
 * and the two stay at zero together instead of the storno counting alone.
 *
 * `ledger.project_on_line` off (the default, D278): no new line takes a project, so nothing but the stornos above
 * carries one and this component is empty; today's figures are unchanged. §H-TENANT on every query.
 */
function journalLineRows(ctx: WorkspaceContext, projectId: string, asOf: string | undefined, from: string | undefined): JournalLineRow[] {
  const side = sideOwnedEntriesSql(ctx);
  const params: unknown[] = [ctx.workspaceId, projectId, ...side.params];
  let cut = '';
  if (from !== undefined) {
    cut += ' AND e.date >= ?';
    params.push(from);
  }
  if (asOf !== undefined) {
    cut += ' AND e.date <= ?';
    params.push(asOf);
  }
  const rows = ctx.store.db
    .prepare(
      `SELECT l.id AS line_id, l.entry_id, e.date, e.ref, e.description, e.source, e.reverses_entry_id,
              l.account_id, a.number AS account_number, a.type AS account_type, l.cost_center_id,
              l.debit_minor, l.credit_minor, l.base_debit_minor, l.base_credit_minor
         FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id
         JOIN account a ON a.id = l.account_id AND a.workspace_id = e.workspace_id
        WHERE e.workspace_id = ? AND l.project_id = ? AND e.status = 'posted' AND a.type IN ('income', 'expense')
          AND e.id NOT IN (${side.sql})${cut}
        ORDER BY e.date, e.id, l.rowid`,
    )
    .all(...params) as (Omit<JournalLineRow, 'baseMinor'> & { debit_minor: number; credit_minor: number; base_debit_minor: number; base_credit_minor: number })[];

  const targetStmt = ctx.store.db.prepare(
    `SELECT l.account_id, l.cost_center_id, l.debit_minor, l.credit_minor, l.project_id, e.reverses_entry_id
       FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
      WHERE e.workspace_id = ? AND e.id = ? AND e.status = 'posted'`,
  );
  type TargetLine = { account_id: string; cost_center_id: string | null; debit_minor: number; credit_minor: number; project_id: string | null; reverses_entry_id: string | null };
  const targets = new Map<string, TargetLine[]>();
  const linesOf = (entryId: string): TargetLine[] => {
    let got = targets.get(entryId);
    if (got === undefined) {
      got = targetStmt.all(ctx.workspaceId, entryId) as TargetLine[];
      targets.set(entryId, got);
    }
    return got;
  };
  // Whether a line (of an entry no side table owns) counts: a plain posting's line does; a storno's line only where
  // it mirrors a counted line of its target. The walk is bounded: a chain is short by construction.
  const counts = (line: { account_id: string; cost_center_id: string | null; debit_minor: number; credit_minor: number; reverses_entry_id: string | null }, hops: number): boolean => {
    if (line.reverses_entry_id === null) return true;
    if (hops > 64) return false;
    return linesOf(line.reverses_entry_id).some(
      (t) =>
        t.project_id === projectId &&
        t.account_id === line.account_id &&
        t.cost_center_id === line.cost_center_id &&
        t.debit_minor === line.credit_minor &&
        t.credit_minor === line.debit_minor &&
        counts(t, hops + 1),
    );
  };

  const textFor = entryTextFor(ctx);
  const out: JournalLineRow[] = [];
  for (const { debit_minor, credit_minor, base_debit_minor, base_credit_minor, ...row } of rows) {
    if (!counts({ ...row, debit_minor, credit_minor }, 0)) continue;
    const baseMinor = row.account_type === 'income' ? base_credit_minor - base_debit_minor : base_debit_minor - base_credit_minor;
    out.push({ ...row, description: textFor(row.entry_id, row.description), baseMinor });
  }
  return out;
}

/**
 * Compute every component of one project ONCE, in base Rappen. The card, the list row, the drilldown, the budget
 * bar and the budget comparison all read this. A monthly window (`from`) cuts time, bills and expense claims by
 * their own day; the PO accrual is read whole and as billed today (a stated limit): what a month received and a later
 * month billed stands in the month of the bill.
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
  const allBills = includeCosts ? billCostRows(ctx, projectId, opts.asOf) : [];
  const bills = opts.from === undefined ? allBills : allBills.filter((b) => b.bill_date >= (opts.from as string));
  const ordered = includeCosts ? poCostRows(ctx, projectId, opts.asOf) : [];
  // US-B03.1: a purchase counts with its bill, whether a match ran or not. A month reads the accrual as it stands today.
  const wholeSpan = opts.from === undefined;
  const billed = billedOnOrderLines(ctx, projectId, ordered, wholeSpan || opts.asOf === undefined ? allBills : ordered.length > 0 ? billCostRows(ctx, projectId, undefined) : [], wholeSpan ? opts.asOf : undefined);
  const poLines = ordered.map((row) => ({ ...row, billed_qty: billed.get(row.id) as number }));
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

  // US-J02.9: the goods the store gave out for the project, as of the slice's last day.
  const goodsShown = includeCosts && goodsShownFor(ctx, projectId);
  const goodsAt = (day: string, counted: readonly BillCostRow[], accrual: readonly PoCostRow[]): { goods: GoodsRow[]; covered: GoodsCoverRow[]; minor: number } => {
    const { goods, mostOut } = projectGoods(ctx, projectId, day);
    const covered = coveredPurchases(ctx, projectId, counted, accrual.flatMap((row) => storedAccrual(ctx, row)), mostOut, day);
    return { goods, covered, minor: goods.reduce((s, g) => s + g.costMinor, 0) - covered.reduce((s, c) => s + c.coveredMinor, 0) };
  };
  const taken = goodsShown ? goodsAt(opts.asOf ?? bookToday(ctx), allBills, poLines) : { goods: [], covered: [], minor: 0 };
  let goodsMinor = taken.minor;
  const goodsByPhase = new Map<string, number>();
  const toPhases = (goods: readonly GoodsRow[], sign: 1 | -1): void => {
    for (const g of goods) if (g.phaseId !== null) goodsByPhase.set(g.phaseId, (goodsByPhase.get(g.phaseId) ?? 0) + sign * g.costMinor);
  };
  toPhases(taken.goods, 1);
  if (goodsShown && opts.from !== undefined) {
    // What the month added: up to its last day, less up to the day before it. The accrual is read whole above, so what
    // is taken off it is too: it stays out of the earlier figure.
    const before = previousDay(opts.from);
    const earlier = goodsAt(before, billCostRows(ctx, projectId, before), []);
    goodsMinor -= earlier.minor;
    toPhases(earlier.goods, -1);
  }

  // KR1-C1: the lines that carry the project themselves. Revenue is read always (as the invoice lines are); cost only
  // where costs are read at all (pj-bud-expenses).
  const journalLines = journalLineRows(ctx, projectId, opts.asOf, opts.from).filter((row) => row.account_type === 'income' || includeCosts);
  let journalRevenueMinor = 0;
  let journalCostMinor = 0;
  for (const row of journalLines) {
    if (row.account_type === 'income') journalRevenueMinor += row.baseMinor;
    else journalCostMinor += row.baseMinor;
  }
  revenueMinor += journalRevenueMinor;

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
    goods: taken.goods,
    goodsCovered: taken.covered,
    goodsMinor,
    goodsByPhase,
    goodsShown,
    journalLines,
    journalRevenueMinor,
    journalCostMinor,
    missing,
  };
}

/** The accrued part of an order line that stands in the store, in stock units. */
function storedAccrual(ctx: WorkspaceContext, row: PoCostRow): CountedPurchase[] {
  const qty = Math.min(unbilledQty(row), row.stored_qty);
  if (row.item_id === null || qty <= 0) return [];
  return [{ sourceKind: 'po_line', sourceId: row.id, itemId: row.item_id, day: workDayOf(ctx, row.po_created_at), qty: qty * row.purchase_factor, minor: poCostValue(row, qty), poLineId: row.id }];
}

/** The cost total of a computation: time + bills + accrual + goods + expense claims + journal lines (committed stays beside it). */
export function costOf(c: Components): number {
  return c.timeMinor + c.expensesMinor + c.purchasesMinor + c.accruedPurchasesMinor + c.goodsMinor + c.claimsMinor + c.journalCostMinor;
}
