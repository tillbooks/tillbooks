/**
 * C03, sales forecasting: a PURE READ MODEL (P5) over C01 deals, C02 quotes and the A08 statements.
 *
 * THIS MODULE WRITES NOTHING. No table, no column, no INSERT, no cache: every figure is recomputed
 * from the source rows on every call, so there is no state to migrate, snapshot or invalidate, and
 * "the invoice landed" changes the answer on the next read with no invalidation step. The module
 * imports neither `postEntry` nor `recordPayment` (asserted structurally in
 * `test/forecast/forecast-c03.test.mjs`), and its only SQL verbs are SELECTs.
 *
 * THE ONE ROUNDING POINT PER DEAL IS C01's. `weightedMinor` (round-once, half away from zero, P2)
 * is imported from the deals module rather than re-implemented, so the board's weighted pill and
 * every C03 aggregate are ONE formula and can never drift apart. Sums are integer additions over
 * the stored CHF base (`value_base_minor`, §H-FX, frozen at capture); C03 never converts and never
 * re-rates history.
 *
 * THE ANTI-DOUBLE-COUNT MODEL (US-C03.3, §6b Fixed): `forecast_revenue` returns three components
 * per month and each expected Rappen appears in exactly ONE of them. A deal-linked quote is
 * represented by its deal (weighted while open, 100 % once won), so it is excluded from the
 * open-quote component; a won deal leaves the forecast the moment an invoice is reachable over the
 * A10 `source_document_id` chain. A foreign-currency quote has NO stored CHF base on the A10 row,
 * so it degrades honestly into `excluded[]` with `needs_fx_rate` (P9), never a silently wrong
 * total. Deals cannot hit that branch: C01's `value_base_minor` is NOT NULL.
 *
 * §H-TENANT: every query below filters `workspace_id = ctx.workspaceId`. Asserted in tests.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { weightedMinor } from '../deals/deals.js';
import { lostReasonList } from '../deals/dealsW3.js';
import type { DealRow } from '../deals/deals.js';
import { computeIncomeStatement } from '../reports/statements.js';
import { DEPOSITS_IN_NET_SQL, isContainer } from '../sales/containerDeposits.js';
import { billedExact } from '../sales/orderInvoiceLink.js';
import { inProportion } from '../sales/lineAmount.js';
import { openNetIssued } from '../sales/orderDiscount.js';
import { NOTHING, isMore, lessExact, valueOf, whole } from '../sales/unitMath.js';
import { bookDayOf, bookToday, fromDayUtc, throughDayUtc } from '../time/day.js';

/** The §H-ENUM base grouping set: single source, extended (never redefined) by a `deal` custom field. */
export const FORECAST_GROUP_BY = ['stage', 'month', 'quarter'] as const;
export type ForecastGroupBy = (typeof FORECAST_GROUP_BY)[number];

/** The 1-24 horizon bound (§6b Fixed): one place, shared by the verb and its tests. */
export const HORIZON_MIN = 1;
export const HORIZON_MAX = 24;

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Integer division rounded HALF AWAY FROM ZERO, the same convention C01's `weightedMinor` uses. */
function divideRoundHalfAway(numerator: number, denominator: number): number {
  const quotient = Math.trunc(numerator / denominator);
  const remainder = Math.abs(numerator % denominator);
  const bump = remainder * 2 >= Math.abs(denominator) ? Math.sign(numerator) || 1 : 0;
  return quotient + bump;
}

function baseCurrency(ctx: WorkspaceContext): string {
  const row = ctx.store.db
    .prepare('SELECT base_currency FROM workspace WHERE id = ?')
    .get(ctx.workspaceId) as { base_currency: string };
  return row.base_currency;
}

/** The bare day (YYYY-MM-DD) of the injected clock; never the wall clock. */
function today(ctx: WorkspaceContext): string {
  return bookToday(ctx);
}

/** 'YYYY-MM' of an ISO day. */
function monthOf(day: string): string {
  return day.slice(0, 7);
}

/** 'YYYY-Qn' of an ISO day. */
function quarterOf(day: string): string {
  const month = Number.parseInt(day.slice(5, 7), 10);
  return `${day.slice(0, 4)}-Q${Math.floor((month - 1) / 3) + 1}`;
}

/** The month key `offset` months after `monthKey` ('YYYY-MM'). */
function addMonths(monthKey: string, offset: number): string {
  const year = Number.parseInt(monthKey.slice(0, 4), 10);
  const month = Number.parseInt(monthKey.slice(5, 7), 10) - 1 + offset;
  const y = year + Math.floor(month / 12);
  const m = (((month % 12) + 12) % 12) + 1;
  return `${y}-${String(m).padStart(2, '0')}`;
}

interface StageRowLite {
  id: string;
  name: string;
  sort: number;
}

/**
 * D235 W5 (C01 US-C01.15, pipe-weighted): a deal's forecast weight. A pipeline set to `weighted = false` counts its
 * deals at their full base value; every other deal is C01's round-once weighted value.
 */
function weightOf(ctx: WorkspaceContext): (deal: DealRow) => number {
  const unweighted = new Set(
    (ctx.store.db.prepare('SELECT id FROM pipeline WHERE workspace_id = ? AND weighted = 0').all(ctx.workspaceId) as { id: string }[]).map((r) => r.id),
  );
  return (deal) => (unweighted.has(deal.pipeline_id) ? deal.value_base_minor : weightedMinor(deal.value_base_minor, deal.probability));
}

/**
 * D235 W5 (C03 US-C03.9, fc-date-field): the day a deal is placed by. `expected_close` (default, today's), `closed_at`
 * (C01 US-C01.9) or the key of a confirmed G00 date field on `deal`. A deal the field leaves empty lands in the first
 * period, as an undated close does. An unknown or non-date field answers `invalid_input`.
 */
function dealDayOf(ctx: WorkspaceContext, dateField: string | undefined): Result | ((deal: DealRow) => string | null) {
  if (dateField === undefined || dateField === 'expected_close') return (deal) => deal.expected_close_on;
  if (dateField === 'closed_at') return (deal) => (deal.closed_at === null || deal.closed_at === undefined ? null : bookDayOf(ctx, deal.closed_at));
  if (typeof dateField !== 'string') return err('invalid_input', { field: 'dateField' });
  const def = ctx.store.db
    .prepare(`SELECT id FROM custom_field_def WHERE workspace_id = ? AND entity_kind = 'deal' AND key = ? AND archived = 0 AND draft = 0 AND type = 'date'`)
    .get(ctx.workspaceId, dateField) as { id: string } | undefined;
  if (def === undefined) return err('invalid_input', { field: 'dateField', reason: 'expected_close, closed_at or a date field on deal', dateField });
  const value = ctx.store.db.prepare('SELECT value FROM custom_field_value WHERE workspace_id = ? AND field_def_id = ? AND entity_id = ?');
  return (deal) => {
    const row = value.get(ctx.workspaceId, def.id, deal.id) as { value: string } | undefined;
    if (row === undefined) return null;
    try {
      const parsed: unknown = JSON.parse(row.value);
      return typeof parsed === 'string' && /^\d{4}-\d{2}-\d{2}/.test(parsed) ? parsed.slice(0, 10) : null;
    } catch {
      return null;
    }
  };
}

function openDeals(ctx: WorkspaceContext, pipelineId?: string): DealRow[] {
  // D235 W3 (C01 US-C01.11): an archived deal has left the forecast.
  const clauses = ['workspace_id = ?', `status = 'open'`, 'archived_at IS NULL'];
  const params: string[] = [ctx.workspaceId];
  if (pipelineId !== undefined) {
    clauses.push('pipeline_id = ?');
    params.push(pipelineId);
  }
  return ctx.store.db
    .prepare(`SELECT * FROM deal WHERE ${clauses.join(' AND ')} ORDER BY created_at`)
    .all(...params) as DealRow[];
}

function pipelineExists(ctx: WorkspaceContext, pipelineId: string): boolean {
  return (
    ctx.store.db.prepare('SELECT id FROM pipeline WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, pipelineId) !==
    undefined
  );
}

interface FieldDefRow {
  id: string;
  key: string;
  type: string;
}

/** A confirmed, unarchived select/multiselect custom field on `deal`, or undefined (G00, read-only). */
function dealGroupField(ctx: WorkspaceContext, key: string): FieldDefRow | undefined {
  return ctx.store.db
    .prepare(
      `SELECT id, key, type FROM custom_field_def
        WHERE workspace_id = ? AND entity_kind = 'deal' AND key = ?
          AND archived = 0 AND draft = 0 AND type IN ('select', 'multiselect')`,
    )
    .get(ctx.workspaceId, key) as FieldDefRow | undefined;
}

/** The custom-field bucket keys of one deal: [] when unset (bucketed under 'none'). */
function fieldValuesOf(ctx: WorkspaceContext, fieldDefId: string, dealId: string): string[] {
  const row = ctx.store.db
    .prepare('SELECT value FROM custom_field_value WHERE workspace_id = ? AND field_def_id = ? AND entity_id = ?')
    .get(ctx.workspaceId, fieldDefId, dealId) as { value: string } | undefined;
  if (row === undefined) return [];
  try {
    const parsed: unknown = JSON.parse(row.value);
    if (typeof parsed === 'string') return parsed.length > 0 ? [parsed] : [];
    if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === 'string' && v.length > 0);
    return [];
  } catch {
    return [];
  }
}

// --- weightedPipeline ---------------------------------------------------------------------------

export interface WeightedPipelineInput {
  pipelineId?: string;
  groupBy?: string;
  horizonMonths?: number;
}

interface PipelineBucket {
  key: string;
  label: string;
  sort: number;
  dealCount: number;
  valueBaseMinor: number;
  weightedMinor: number;
}

/**
 * US-C03.1: the weighted pipeline over OPEN deals, grouped by stage, expected-close month/quarter,
 * or a registered `deal` select/multiselect custom field (§6b). Totals are computed over the DEAL
 * SET, never over the rows, so they are byte-identical for every valid `groupBy` (a multiselect
 * deal appears under each of its values, but is counted once in every total; §7 invariance).
 */
export function weightedPipeline(ctx: WorkspaceContext, input: WeightedPipelineInput = {}): Result {
  if (input.pipelineId !== undefined && !pipelineExists(ctx, input.pipelineId)) {
    return err('not_found', { pipelineId: input.pipelineId });
  }
  if (input.horizonMonths !== undefined) {
    if (!Number.isInteger(input.horizonMonths) || input.horizonMonths < HORIZON_MIN || input.horizonMonths > HORIZON_MAX) {
      return err('invalid_horizon', { horizonMonths: input.horizonMonths, allowed: `${HORIZON_MIN}-${HORIZON_MAX}` });
    }
  }
  const groupBy = input.groupBy ?? 'stage';
  let field: FieldDefRow | undefined;
  if (!(FORECAST_GROUP_BY as readonly string[]).includes(groupBy)) {
    field = dealGroupField(ctx, groupBy);
    if (field === undefined) {
      return err('invalid_group_by', { groupBy, allowed: [...FORECAST_GROUP_BY], hint: 'or a confirmed select/multiselect custom-field key on deal' });
    }
  }

  let deals = openDeals(ctx, input.pipelineId);
  // The horizon fence keeps DATELESS deals: a deal without a close date is unscheduled, not gone
  // (US-C03.1 boundary: never silently dropped).
  if (input.horizonMonths !== undefined) {
    const horizonEndMonth = addMonths(monthOf(today(ctx)), input.horizonMonths - 1);
    deals = deals.filter((d) => d.expected_close_on === null || monthOf(d.expected_close_on) <= horizonEndMonth);
  }

  const stages = new Map<string, StageRowLite>();
  if (groupBy === 'stage') {
    const rows = ctx.store.db
      .prepare('SELECT id, name, sort FROM pipeline_stage WHERE workspace_id = ?')
      .all(ctx.workspaceId) as StageRowLite[];
    for (const s of rows) stages.set(s.id, s);
  }

  /** The bucket keys ONE deal lands in (usually one; a multiselect value set can be several). */
  const bucketsOf = (deal: DealRow): { key: string; label: string; sort: number }[] => {
    if (field !== undefined) {
      const values = fieldValuesOf(ctx, field.id, deal.id);
      if (values.length === 0) return [{ key: 'none', label: 'none', sort: Number.MAX_SAFE_INTEGER }];
      return values.map((v) => ({ key: v, label: v, sort: 0 }));
    }
    if (groupBy === 'stage') {
      const stage = stages.get(deal.stage_id);
      return [{ key: deal.stage_id, label: stage?.name ?? deal.stage_id, sort: stage?.sort ?? 0 }];
    }
    if (deal.expected_close_on === null) return [{ key: 'none', label: 'none', sort: Number.MAX_SAFE_INTEGER }];
    const key = groupBy === 'month' ? monthOf(deal.expected_close_on) : quarterOf(deal.expected_close_on);
    return [{ key, label: key, sort: 0 }];
  };

  const buckets = new Map<string, PipelineBucket>();
  let totalValueBaseMinor = 0;
  let totalWeightedMinor = 0;
  const weight = weightOf(ctx);
  for (const deal of deals) {
    const weighted = weight(deal);
    // Totals count the DEAL once, whatever the grouping (§7 invariance).
    totalValueBaseMinor += deal.value_base_minor;
    totalWeightedMinor += weighted;
    for (const target of bucketsOf(deal)) {
      let bucket = buckets.get(target.key);
      if (bucket === undefined) {
        bucket = { key: target.key, label: target.label, sort: target.sort, dealCount: 0, valueBaseMinor: 0, weightedMinor: 0 };
        buckets.set(target.key, bucket);
      }
      bucket.dealCount += 1;
      bucket.valueBaseMinor += deal.value_base_minor;
      bucket.weightedMinor += weighted;
    }
  }

  const rows = [...buckets.values()]
    .sort((a, b) => a.sort - b.sort || a.key.localeCompare(b.key))
    .map(({ sort: _sort, ...row }) => row);

  return ok({
    groupBy,
    rows,
    totalDealCount: deals.length,
    totalValueBaseMinor,
    totalWeightedMinor,
    baseCurrency: baseCurrency(ctx),
  });
}

// --- salesKpis ----------------------------------------------------------------------------------

export interface SalesKpisInput {
  pipelineId?: string;
  from: string;
  to: string;
  /** D235 W3 (C03 US-C03.10, lost-report): `lost_reason` adds the lost deals counted and valued by reason. */
  groupBy?: string;
}

/** The bucket a lost reason outside the workspace list lands in (free text), and the one for no reason. */
export const LOST_REASON_OTHER = 'Anderer Grund';
export const LOST_REASON_NONE = 'Ohne Grund';

/**
 * The close timestamp of a won/lost deal: `deal.closed_at`, which `deals_mark` writes (D235 W3, C01 US-C01.9;
 * generation 24 filled it for older deals). Only a row without it falls back to the OP5 timeline note `markDeal`
 * appended, then to `updated_at`, so a later edit never moves a close date.
 */
function closedAtOf(ctx: WorkspaceContext, dealId: string, status: 'won' | 'lost', updatedAt: string, closedAt?: string | null): string {
  if (typeof closedAt === 'string' && closedAt !== '') return closedAt;
  const prefix = status === 'won' ? 'Deal gewonnen:%' : 'Deal verloren:%';
  const row = ctx.store.db
    .prepare(
      'SELECT MAX(occurred_at) AS at FROM contact_activity WHERE workspace_id = ? AND deal_id = ? AND body LIKE ?',
    )
    .get(ctx.workspaceId, dealId, prefix) as { at: string | null };
  return row.at ?? updatedAt;
}

const DAY_MS = 86_400_000;

/**
 * US-C03.2: conversion rate (integer basis points), average WON deal size (round-once at the
 * division, P2) and average sales-cycle length in whole days, over deals CLOSED in the window.
 * `sample: 0` answers null KPIs, never a fake 0 % (P9).
 */
export function salesKpis(ctx: WorkspaceContext, input: SalesKpisInput): Result {
  if (typeof input.from !== 'string' || !ISO_DAY.test(input.from) || typeof input.to !== 'string' || !ISO_DAY.test(input.to)) {
    return err('invalid_range', { from: input.from, to: input.to, reason: 'from/to must be YYYY-MM-DD' });
  }
  if (input.from > input.to) return err('invalid_range', { from: input.from, to: input.to });
  if (input.pipelineId !== undefined && !pipelineExists(ctx, input.pipelineId)) {
    return err('not_found', { pipelineId: input.pipelineId });
  }
  if (input.groupBy !== undefined && input.groupBy !== 'lost_reason') {
    return err('invalid_group_by', { groupBy: input.groupBy, allowed: ['lost_reason'] });
  }
  const reasonList = input.groupBy === 'lost_reason' ? lostReasonList(ctx) : [];
  const byReason = new Map<string, { reason: string; count: number; valueBaseMinor: number }>();

  const clauses = ['workspace_id = ?', `status IN ('won', 'lost')`];
  const params: string[] = [ctx.workspaceId];
  if (input.pipelineId !== undefined) {
    clauses.push('pipeline_id = ?');
    params.push(input.pipelineId);
  }
  const closed = ctx.store.db
    .prepare(`SELECT * FROM deal WHERE ${clauses.join(' AND ')}`)
    .all(...params) as DealRow[];

  let wonCount = 0;
  let lostCount = 0;
  let wonValueMinor = 0;
  let cycleMsTotal = 0;
  for (const deal of closed) {
    const status = deal.status as 'won' | 'lost';
    const closedAt = closedAtOf(ctx, deal.id, status, deal.updated_at, deal.closed_at);
    const closedDay = bookDayOf(ctx, closedAt);
    if (closedDay < input.from || closedDay > input.to) continue;
    if (status === 'won') {
      wonCount += 1;
      wonValueMinor += deal.value_base_minor;
      cycleMsTotal += Math.max(0, Date.parse(closedAt) - Date.parse(deal.created_at));
    } else {
      lostCount += 1;
      if (input.groupBy === 'lost_reason') {
        const reason = deal.lost_reason === null ? LOST_REASON_NONE : reasonList.includes(deal.lost_reason) ? deal.lost_reason : LOST_REASON_OTHER;
        const row = byReason.get(reason) ?? { reason, count: 0, valueBaseMinor: 0 };
        row.count += 1;
        row.valueBaseMinor += deal.value_base_minor;
        byReason.set(reason, row);
      }
    }
  }

  const sample = wonCount + lostCount;
  return ok({
    conversionRateBp: sample === 0 ? null : divideRoundHalfAway(wonCount * 10_000, sample),
    avgDealSizeMinor: wonCount === 0 ? null : divideRoundHalfAway(wonValueMinor, wonCount),
    avgCycleDays: wonCount === 0 ? null : divideRoundHalfAway(cycleMsTotal, wonCount * DAY_MS),
    wonCount,
    lostCount,
    sample,
    ...(input.groupBy === 'lost_reason'
      ? { lostReasons: [...byReason.values()].sort((a, b) => b.count - a.count || b.valueBaseMinor - a.valueBaseMinor || a.reason.localeCompare(b.reason)) }
      : {}),
    baseCurrency: baseCurrency(ctx),
  });
}

// --- stageConversion (D235 W3, C03 US-C03.10, fc-conversion) ---------------------------------------

export interface StageConversionInput {
  pipelineId?: string;
  from: string;
  to: string;
}

/**
 * Per open stage of a pipeline, over the stage moves C01 recorded in the period (`deal_history`, field `stageId`):
 * how many deals left the stage and how many of them went forward (to a later open stage or the won stage, never
 * the lost one), as integer basis points; and the pipeline-to-close rate, the share of deals created in the period
 * that are won now. `sample: 0` answers a null rate, never 0 %. Moves recorded before the history existed (D235 W3)
 * are not counted.
 */
export function stageConversion(ctx: WorkspaceContext, input: StageConversionInput): Result {
  if (typeof input.from !== 'string' || !ISO_DAY.test(input.from) || typeof input.to !== 'string' || !ISO_DAY.test(input.to)) {
    return err('invalid_range', { from: input.from, to: input.to, reason: 'from/to must be YYYY-MM-DD' });
  }
  if (input.from > input.to) return err('invalid_range', { from: input.from, to: input.to });
  const pipeline = (input.pipelineId !== undefined
    ? ctx.store.db.prepare('SELECT id, name FROM pipeline WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.pipelineId)
    : ctx.store.db.prepare('SELECT id, name FROM pipeline WHERE workspace_id = ? ORDER BY created_at LIMIT 1').get(ctx.workspaceId)) as { id: string; name: string } | undefined;
  if (pipeline === undefined) {
    if (input.pipelineId !== undefined) return err('not_found', { pipelineId: input.pipelineId });
    return ok({ pipelineId: null, stages: [], createdCount: 0, wonCount: 0, pipelineToCloseBp: null });
  }
  const stages = ctx.store.db
    .prepare('SELECT id, name, sort, outcome FROM pipeline_stage WHERE workspace_id = ? AND pipeline_id = ? ORDER BY sort')
    .all(ctx.workspaceId, pipeline.id) as { id: string; name: string; sort: number; outcome: string | null }[];
  const byId = new Map(stages.map((st) => [st.id, st]));
  const moves = ctx.store.db
    .prepare(
      `SELECT h.deal_id, h.from_value, h.to_value FROM deal_history h
         JOIN deal d ON d.workspace_id = h.workspace_id AND d.id = h.deal_id
        WHERE h.workspace_id = ? AND d.pipeline_id = ? AND h.field = 'stageId'
          AND substr(h.at, 1, 10) >= ? AND substr(h.at, 1, 10) <= ?
        ORDER BY h.at, h.rowid`,
    )
    .all(ctx.workspaceId, pipeline.id, input.from, input.to) as { deal_id: string; from_value: string | null; to_value: string | null }[];
  const left = new Map<string, Set<string>>();
  const forward = new Map<string, Set<string>>();
  for (const m of moves) {
    const from = m.from_value === null ? undefined : byId.get(m.from_value);
    const to = m.to_value === null ? undefined : byId.get(m.to_value);
    if (from === undefined || to === undefined || from.outcome !== null) continue;
    (left.get(from.id) ?? left.set(from.id, new Set()).get(from.id))?.add(m.deal_id);
    const isForward = to.outcome === 'won' || (to.outcome === null && to.sort > from.sort);
    if (isForward) (forward.get(from.id) ?? forward.set(from.id, new Set()).get(from.id))?.add(m.deal_id);
  }
  const rows = stages
    .filter((st) => st.outcome === null)
    .map((st) => {
      const sample = left.get(st.id)?.size ?? 0;
      const fwd = forward.get(st.id)?.size ?? 0;
      return { stageId: st.id, name: st.name, sample, forwardCount: fwd, forwardRateBp: sample === 0 ? null : divideRoundHalfAway(fwd * 10_000, sample) };
    });
  const created = ctx.store.db
    .prepare(
      `SELECT COUNT(*) AS n, SUM(CASE WHEN status = 'won' THEN 1 ELSE 0 END) AS won FROM deal
        WHERE workspace_id = ? AND pipeline_id = ? AND created_at >= ? AND created_at < ?`,
    )
    .get(ctx.workspaceId, pipeline.id, fromDayUtc(ctx, input.from), throughDayUtc(ctx, input.to)) as { n: number; won: number | null };
  const wonCount = created.won ?? 0;
  return ok({
    pipelineId: pipeline.id,
    stages: rows,
    createdCount: created.n,
    wonCount,
    pipelineToCloseBp: created.n === 0 ? null : divideRoundHalfAway(wonCount * 10_000, created.n),
  });
}

// --- revenue ------------------------------------------------------------------------------------

export interface RevenueInput {
  horizonMonths: number;
  /** D235 W5 (US-C03.9): `expected_close` (default), `closed_at`, or a date field key on `deal`. */
  dateField?: string;
}

interface RevenuePeriod {
  periodKey: string;
  weightedOpenMinor: number;
  wonUninvoicedMinor: number;
  openQuotesMinor: number;
  /** D235 W3 (C03 US-C03.8, fc-orders): confirmed D03 orders' net value not yet on an issued invoice. */
  ordersUninvoicedMinor: number;
  totalMinor: number;
}

/** The C02-linked quote ids of one deal: `deal.quote_id` plus every quote carrying its `deal_id`. */
function linkedQuoteIds(ctx: WorkspaceContext, deal: DealRow): string[] {
  const ids = new Set<string>();
  if (deal.quote_id !== null) ids.add(deal.quote_id);
  const rows = ctx.store.db
    .prepare(`SELECT id FROM document WHERE workspace_id = ? AND type = 'quote' AND deal_id = ?`)
    .all(ctx.workspaceId, deal.id) as { id: string }[];
  for (const row of rows) ids.add(row.id);
  return [...ids];
}

/**
 * True when an ISSUED A11 invoice is reachable from `quoteId`: over `source_document_id` (quote, or quote to A10
 * order) or through a D03 sales order raised from the quote (its invoice carries no source; its lines link to the
 * order lines in `so_line_invoice`, and the order names its quote). A draft or a cancelled invoice never counts (D235,
 * US-C03.7: "invoiced" means an issued invoice, the same rule as D03 US-D03.9).
 */
function invoiceReachableFromQuote(ctx: WorkspaceContext, quoteId: string): boolean {
  const row = ctx.store.db
    .prepare(
      `SELECT COUNT(*) AS n FROM document inv
        WHERE inv.workspace_id = ? AND inv.type = 'invoice' AND inv.status NOT IN ('draft', 'cancelled')
          AND (inv.source_document_id = ?
               OR inv.source_document_id IN (
                    SELECT o.id FROM document o
                     WHERE o.workspace_id = ? AND o.type = 'order' AND o.source_document_id = ?)
               OR inv.id IN (
                    SELECT l.invoice_id FROM so_line_invoice l
                      JOIN so_line sl ON sl.workspace_id = l.workspace_id AND sl.id = l.so_line_id
                      JOIN sales_order so ON so.workspace_id = sl.workspace_id AND so.id = sl.sales_order_id
                     WHERE l.workspace_id = ? AND so.quote_id = ?))`,
    )
    .get(ctx.workspaceId, quoteId, ctx.workspaceId, quoteId, ctx.workspaceId, quoteId) as { n: number };
  return row.n > 0;
}

/** US-C03.3 (b): a won deal is "invoiced" once ANY linked quote reaches an invoice. */
function dealInvoiced(ctx: WorkspaceContext, deal: DealRow): boolean {
  return linkedQuoteIds(ctx, deal).some((quoteId) => invoiceReachableFromQuote(ctx, quoteId));
}

/**
 * D235 W3 (C03 US-C03.8): every confirmed, partly delivered or delivered D03 order with the net value, in the base
 * currency, of what is ordered and neither struck (`closed_qty`, D03 US-D03.20) nor on an ISSUED invoice (a draft or
 * a cancelled invoice never counts, the US-D03.9 rule). A foreign order line without a frozen base price answers the
 * order as `needs_fx_rate`. A cancelled or fully invoiced order counts nothing.
 */
function ordersUninvoiced(ctx: WorkspaceContext, base: string): { id: string; quoteId: string | null; expectedOn: string | null; openMinor: number; reason: string | null }[] {
  const orders = ctx.store.db
    .prepare(
      `SELECT id, quote_id, currency, expected_on FROM sales_order
        WHERE workspace_id = ? AND status IN ('confirmed', 'partially_delivered', 'delivered') ORDER BY created_at`,
    )
    .all(ctx.workspaceId) as { id: string; quote_id: string | null; currency: string; expected_on: string | null }[];
  const lines = ctx.store.db.prepare(
    `SELECT sl.id, sl.item_id, sl.qty, sl.closed_qty, sl.unit_price_rappen, sl.unit_price_base_rappen, sl.discount_kind, sl.discount_value, sl.discount_qty
       FROM so_line sl WHERE sl.workspace_id = ? AND sl.sales_order_id = ?`,
  );
  return orders.map((o) => {
    let openMinor = 0;
    let reason: string | null = null;
    for (const l of lines.all(ctx.workspaceId, o.id) as { id: string; item_id: string | null; qty: number; closed_qty: number; unit_price_rappen: number; unit_price_base_rappen: number | null; discount_kind: string | null; discount_value: number | null; discount_qty: number | null }[]) {
      // J02 US-J02.10: the deposit of a container will be a debt, no turnover.
      if (isContainer(ctx, l.item_id)) continue;
      const open = lessExact(whole(l.qty - l.closed_qty), billedExact(ctx, l.id, { issued: true }));
      if (!isMore(open, NOTHING)) continue;
      const price = o.currency === base ? l.unit_price_rappen : l.unit_price_base_rappen;
      if (price === null) {
        reason = 'needs_fx_rate';
        break;
      }
      const gross = valueOf(open, l.unit_price_rappen);
      // D04.3a: with a discount, in the proportion the open net has to the open gross.
      openMinor += l.discount_kind === null ? valueOf(open, price) : inProportion(valueOf(open, price), openNetIssued(ctx, l, gross), gross);
    }
    return { id: o.id, quoteId: o.quote_id, expectedOn: o.expected_on, openMinor: reason === null ? openMinor : 0, reason };
  });
}

interface QuoteRowLite {
  id: string;
  currency: string;
  total_minor: number;
  valid_until: string | null;
}

/**
 * US-C03.3: the per-month revenue forecast over the horizon. Three components, each Rappen in
 * exactly one (see the module docblock): (a) weighted open deals by expected-close month (overdue
 * or dateless closes land in the FIRST period, the "could close now" bucket), (b) won deals with
 * no reachable invoice at 100 %, (c) sent, unexpired, DEAL-LESS quotes at 100 % of their
 * base-currency total (without the deposits of containers, which are no turnover). Foreign-currency quotes degrade into `excluded[]` (P9, §H-FX).
 */
export function revenue(ctx: WorkspaceContext, input: RevenueInput): Result {
  if (!Number.isInteger(input.horizonMonths) || input.horizonMonths < HORIZON_MIN || input.horizonMonths > HORIZON_MAX) {
    return err('invalid_horizon', { horizonMonths: input.horizonMonths, allowed: `${HORIZON_MIN}-${HORIZON_MAX}` });
  }
  const dealDay = dealDayOf(ctx, input.dateField);
  if (typeof dealDay !== 'function') return dealDay;
  const weight = weightOf(ctx);

  const day = today(ctx);
  const firstMonth = monthOf(day);
  const periodKeys: string[] = [];
  for (let i = 0; i < input.horizonMonths; i += 1) periodKeys.push(addMonths(firstMonth, i));
  const lastMonth = periodKeys[periodKeys.length - 1] as string;
  const periods = new Map<string, RevenuePeriod>(
    periodKeys.map((periodKey) => [
      periodKey,
      { periodKey, weightedOpenMinor: 0, wonUninvoicedMinor: 0, openQuotesMinor: 0, ordersUninvoicedMinor: 0, totalMinor: 0 },
    ]),
  );
  const bucketFor = (isoDay: string | null): RevenuePeriod | undefined => {
    const month = isoDay === null ? firstMonth : monthOf(isoDay) < firstMonth ? firstMonth : monthOf(isoDay);
    if (month > lastMonth) return undefined;
    return periods.get(month);
  };

  const excluded: { quoteId?: string; salesOrderId?: string; reason: string }[] = [];
  const base = baseCurrency(ctx);

  // (a) weighted open deals. D235 W5 (US-C03.9, fc-board): each placed deal is listed with its period, so the
  // Studio's month board shows the cards the figures are made of.
  const placed: { dealId: string; title: string; periodKey: string; weightedMinor: number; expectedCloseOn: string | null }[] = [];
  for (const deal of openDeals(ctx)) {
    const bucket = bucketFor(dealDay(deal));
    if (bucket === undefined) continue; // expected close beyond the horizon: outside this window.
    bucket.weightedOpenMinor += weight(deal);
    placed.push({ dealId: deal.id, title: deal.title, periodKey: bucket.periodKey, weightedMinor: weight(deal), expectedCloseOn: deal.expected_close_on });
  }

  // (d) D235 W3 (US-C03.8): confirmed, partly delivered or delivered D03 orders at the net value of their open,
  // uninvoiced quantity. Read first: a deal whose quote became such an order counts once, as the order.
  const orders = ordersUninvoiced(ctx, base);
  for (const order of orders) {
    if (order.reason !== null) {
      excluded.push({ salesOrderId: order.id, reason: order.reason });
      continue;
    }
    if (order.openMinor === 0) continue;
    const bucket = bucketFor(order.expectedOn);
    if (bucket === undefined) continue;
    bucket.ordersUninvoicedMinor += order.openMinor;
  }
  const quotesWithOrder = new Set(orders.map((o) => o.quoteId).filter((q): q is string => q !== null));

  // (b) won, not yet invoiced, at 100 %. An archived deal has left the forecast (C01 US-C01.11).
  const wonDeals = ctx.store.db
    .prepare(`SELECT * FROM deal WHERE workspace_id = ? AND status = 'won' AND archived_at IS NULL`)
    .all(ctx.workspaceId) as DealRow[];
  for (const deal of wonDeals) {
    if (dealInvoiced(ctx, deal)) continue;
    if (linkedQuoteIds(ctx, deal).some((q) => quotesWithOrder.has(q))) continue; // counted as its order (d)
    const bucket = bucketFor(dealDay(deal));
    if (bucket === undefined) continue;
    bucket.wonUninvoicedMinor += deal.value_base_minor;
  }

  // (c) sent, unexpired quotes with NO deal on either side of the link (dedup, deal preferred).
  const quotes = ctx.store.db
    .prepare(
      `SELECT q.id, q.currency, q.valid_until, q.total_minor - COALESCE((SELECT SUM(l.line_total_minor) FROM document_line l
                 JOIN container_item c ON c.workspace_id = l.workspace_id AND c.item_id = l.item_id AND c.ended_at IS NULL
                WHERE l.workspace_id = q.workspace_id AND l.document_id = q.id AND COALESCE(l.optional, 0) = 0), 0) AS total_minor FROM document q
        WHERE q.workspace_id = ? AND q.type = 'quote' AND q.status = 'sent'
          AND q.deal_id IS NULL
          AND (q.valid_until IS NULL OR q.valid_until >= ?)
          AND NOT EXISTS (SELECT 1 FROM deal d WHERE d.workspace_id = q.workspace_id AND d.quote_id = q.id)`,
    )
    .all(ctx.workspaceId, day) as QuoteRowLite[];
  for (const quote of quotes) {
    if (quote.currency !== base) {
      // The A10 document row stores no CHF base total (§H-FX): degrade honestly, never convert here.
      excluded.push({ quoteId: quote.id, reason: 'needs_fx_rate' });
      continue;
    }
    const bucket = bucketFor(quote.valid_until);
    if (bucket === undefined) continue;
    bucket.openQuotesMinor += quote.total_minor;
  }

  const rows = periodKeys.map((key) => {
    const p = periods.get(key) as RevenuePeriod;
    p.totalMinor = p.weightedOpenMinor + p.wonUninvoicedMinor + p.openQuotesMinor + p.ordersUninvoicedMinor;
    return p;
  });
  return ok({
    horizonMonths: input.horizonMonths,
    dateField: input.dateField ?? 'expected_close',
    rows,
    totalWeightedOpenMinor: rows.reduce((sum, r) => sum + r.weightedOpenMinor, 0),
    totalWonUninvoicedMinor: rows.reduce((sum, r) => sum + r.wonUninvoicedMinor, 0),
    totalOpenQuotesMinor: rows.reduce((sum, r) => sum + r.openQuotesMinor, 0),
    totalOrdersUninvoicedMinor: rows.reduce((sum, r) => sum + r.ordersUninvoicedMinor, 0),
    totalMinor: rows.reduce((sum, r) => sum + r.totalMinor, 0),
    excluded,
    baseCurrency: base,
    // The deal rows name deals (title, value, close day): only for a caller who also reads deals (`deals.read`, the
    // deals_list gate). A read_books-only caller keeps the aggregate forecast and gets no deal row.
    openDeals: ctx.capabilities.assert('deals.read').ok ? placed : [],
  });
}

// --- vsActual -----------------------------------------------------------------------------------

export interface VsActualInput {
  period: string;
}

const LAST_DAY_OF_MONTH = (year: number, month: number): string => {
  // Day 0 of the NEXT month is the last day of this one; UTC-safe because only Y/M/D are read.
  const d = new Date(Date.UTC(year, month, 0));
  return d.toISOString().slice(0, 10);
};

/** Parse a period token: 'YYYY' | 'YYYY-MM' | 'YYYY-Qn' → [start, end], or undefined. */
export function parsePeriod(period: string): { start: string; end: string } | undefined {
  if (/^\d{4}$/.test(period)) {
    const year = Number.parseInt(period, 10);
    if (year < 1900 || year > 2999) return undefined;
    return { start: `${period}-01-01`, end: `${period}-12-31` };
  }
  const monthMatch = /^(\d{4})-(\d{2})$/.exec(period);
  if (monthMatch !== null) {
    const year = Number.parseInt(monthMatch[1] as string, 10);
    const month = Number.parseInt(monthMatch[2] as string, 10);
    if (year < 1900 || year > 2999 || month < 1 || month > 12) return undefined;
    return { start: `${period}-01`, end: LAST_DAY_OF_MONTH(year, month) };
  }
  const quarterMatch = /^(\d{4})-Q([1-4])$/.exec(period);
  if (quarterMatch !== null) {
    const year = Number.parseInt(quarterMatch[1] as string, 10);
    const q = Number.parseInt(quarterMatch[2] as string, 10);
    if (year < 1900 || year > 2999) return undefined;
    const startMonth = (q - 1) * 3 + 1;
    return {
      start: `${year}-${String(startMonth).padStart(2, '0')}-01`,
      end: LAST_DAY_OF_MONTH(year, startMonth + 2),
    };
  }
  return undefined;
}

interface InvoiceRowLite {
  id: string;
  subtotal_minor: number;
  source_document_id: string | null;
}

/** True when a quote is owned by a deal (either link side). */
function quoteHasDeal(ctx: WorkspaceContext, quoteId: string): boolean {
  const quote = ctx.store.db
    .prepare(`SELECT deal_id FROM document WHERE workspace_id = ? AND id = ? AND type = 'quote'`)
    .get(ctx.workspaceId, quoteId) as { deal_id: string | null } | undefined;
  if (quote === undefined) return false;
  if (quote.deal_id !== null) return true;
  const owner = ctx.store.db
    .prepare('SELECT COUNT(*) AS n FROM deal WHERE workspace_id = ? AND quote_id = ?')
    .get(ctx.workspaceId, quoteId) as { n: number };
  return owner.n > 0;
}

/**
 * True when an invoice's `source_document_id` chain, or the D03 order it was raised from (D235, US-C03.7), reaches a
 * quote a deal owns (either link side).
 */
function invoiceDealLinked(ctx: WorkspaceContext, invoice: InvoiceRowLite): boolean {
  // The invoice D03 drafts carries no `source_document_id`: its lines link to the order lines (`so_line_invoice`)
  // and the order names its quote. `invoiceReachableFromQuote` walks the same join from the quote side.
  const viaOrder = ctx.store.db
    .prepare(
      `SELECT DISTINCT so.quote_id AS quote_id FROM so_line_invoice l
         JOIN so_line sl ON sl.workspace_id = l.workspace_id AND sl.id = l.so_line_id
         JOIN sales_order so ON so.workspace_id = sl.workspace_id AND so.id = sl.sales_order_id
        WHERE l.workspace_id = ? AND l.invoice_id = ? AND so.quote_id IS NOT NULL`,
    )
    .all(ctx.workspaceId, invoice.id) as { quote_id: string }[];
  if (viaOrder.some((r) => quoteHasDeal(ctx, r.quote_id))) return true;
  let sourceId = invoice.source_document_id;
  for (let hops = 0; sourceId !== null && hops < 5; hops += 1) {
    const doc = ctx.store.db
      .prepare('SELECT id, type, deal_id, source_document_id FROM document WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, sourceId) as
      | { id: string; type: string; deal_id: string | null; source_document_id: string | null }
      | undefined;
    if (doc === undefined) return false;
    if (doc.type === 'quote') {
      if (doc.deal_id !== null) return true;
      const owner = ctx.store.db
        .prepare('SELECT COUNT(*) AS n FROM deal WHERE workspace_id = ? AND quote_id = ?')
        .get(ctx.workspaceId, doc.id) as { n: number };
      return owner.n > 0;
    }
    sourceId = doc.source_document_id;
  }
  return false;
}

/**
 * US-C03.4: forecast vs actual for a closed period. `actual` is the A08 income statement's
 * `netto_erloese` subtotal (posted revenue net of VAT, §H-VAT-TRACE); the pipeline view is won-deal
 * base value with the OP5 close date in the period; the two gap buckets name where they diverge.
 * Stores NOTHING (P5): "what did the forecast say last March" belongs to F01's scheduled exports.
 */
export function vsActual(ctx: WorkspaceContext, input: VsActualInput): Result {
  if (typeof input.period !== 'string') return err('invalid_period', { period: input.period });
  const window = parsePeriod(input.period);
  if (window === undefined) {
    return err('invalid_period', { period: input.period, allowed: 'YYYY | YYYY-MM | YYYY-Qn' });
  }

  const statement = computeIncomeStatement(ctx, { periodStart: window.start, periodEnd: window.end });
  if (!statement.ok) return statement;
  const sections = (statement as unknown as { sections: { key: string; subtotalMinor: number }[] }).sections;
  const actualRevenueMinor = sections.find((s) => s.key === 'netto_erloese')?.subtotalMinor ?? 0;

  const wonDeals = ctx.store.db
    .prepare(`SELECT * FROM deal WHERE workspace_id = ? AND status = 'won'`)
    .all(ctx.workspaceId) as DealRow[];
  let wonInPeriodMinor = 0;
  let wonNotInvoicedMinor = 0;
  let wonInPeriodCount = 0;
  for (const deal of wonDeals) {
    const closedDay = bookDayOf(ctx, closedAtOf(ctx, deal.id, 'won', deal.updated_at, deal.closed_at));
    if (closedDay < window.start || closedDay > window.end) continue;
    wonInPeriodCount += 1;
    wonInPeriodMinor += deal.value_base_minor;
    if (!dealInvoiced(ctx, deal)) wonNotInvoicedMinor += deal.value_base_minor;
  }

  // POSTED invoices issued in the period whose source chain reaches no deal: the revenue that never
  // went through the pipeline, at `subtotal_minor` (net and without deposits, matching the actual side).
  const invoices = ctx.store.db
    .prepare(
      `SELECT d.id, d.subtotal_minor - ${DEPOSITS_IN_NET_SQL} AS subtotal_minor, d.source_document_id FROM document d
        WHERE d.workspace_id = ? AND d.type = 'invoice' AND d.posted_entry_id IS NOT NULL
          AND d.issue_date >= ? AND d.issue_date <= ?`,
    )
    .all(ctx.workspaceId, window.start, window.end) as InvoiceRowLite[];
  let invoicedWithoutDealMinor = 0;
  let invoicedWithoutDealCount = 0;
  for (const invoice of invoices) {
    if (invoiceDealLinked(ctx, invoice)) continue;
    invoicedWithoutDealCount += 1;
    invoicedWithoutDealMinor += invoice.subtotal_minor;
  }

  return ok({
    period: input.period,
    periodStart: window.start,
    periodEnd: window.end,
    actualRevenueMinor,
    wonInPeriodMinor,
    deltaMinor: actualRevenueMinor - wonInPeriodMinor,
    wonNotInvoicedMinor,
    invoicedWithoutDealMinor,
    sample: wonInPeriodCount + invoicedWithoutDealCount,
    baseCurrency: baseCurrency(ctx),
  });
}
